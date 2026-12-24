import { ethers } from 'hardhat'
import { expect } from 'chai'
import { loadFixture, time } from '@nomicfoundation/hardhat-network-helpers'
import { completeFixture } from './shared/completeFixture'
import { useRealTimePoolLib } from './shared/realTimePoolLib'
import { encodePriceSqrt, expandTo18Decimals, FeeAmount, getMaxTick, getMinTick, TICK_SPACINGS } from './shared/utilities'

function predictTokenListsID(tokens: string[], isContract: boolean): string {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["bool", "address[]"], [isContract, tokens]))
}

/**
 * First functional coverage for Dex223 MarginModule. It previously had none, despite holding
 * collateral, issuing loans and executing liquidations.
 */
describe('MarginModule', () => {
  const DAY = 24 * 60 * 60

  async function fx() {
    const { factory, router, tokens, converter, weth9, nft } = await loadFixture(completeFixture)
    const [wallet, other] = await ethers.getSigners()
    await useRealTimePoolLib(factory)

    const TWAP_WINDOW = 1800
    const oracle = await (await ethers.getContractFactory('MarginTestOracle')).deploy(factory.target, TWAP_WINDOW)
    const mm = await (await ethers.getContractFactory('MarginModule')).deploy(factory.target, router.target, oracle.target)

    const base = tokens[0]      // baseAsset (loan currency)
    const collat = tokens[1]    // collateral

    const listTokens = [base.target.toString(), collat.target.toString()]
    await mm.addTokenlist(listTokens, false)
    const whitelistId = await predictTokenListsID(listTokens, false)

    const now = (await ethers.provider.getBlock('latest'))!.timestamp

    const orderParams = {
      whitelistId,
      interestRate: 10n,
      duration: BigInt(30 * DAY),
      minLoan: 1n,
      liquidationRewardAmount: expandTo18Decimals(1) / 1000n,
      liquidationRewardAsset: base.target.toString(),
      asset: base.target.toString(),
      deadline: BigInt(now + 365 * DAY),
      currencyLimit: 5n,
      leverage: 5n,
      oracle: await oracle.getAddress(),
      collateral: [collat.target.toString()],
    }

    const third = tokens[2]     // a second collateral-like asset, for multi-asset positions
    const collat223 = tokens[4] // ERC-223 wrapper of `collat` (the pool's other side)

    // A pool with liquidity between `other` and the base asset, so the Oracle can price the position.
    async function seedPoolWith(other: typeof collat, otherTwin: typeof collat) {
      const TS = TICK_SPACINGS[FeeAmount.MEDIUM]
      const [t0, t1] = base.target.toString().toLowerCase() < other.target.toString().toLowerCase()
        ? [base, other] : [other, base]
      const [w0, w1] = base.target.toString().toLowerCase() < other.target.toString().toLowerCase()
        ? [tokens[3], otherTwin] : [otherTwin, tokens[3]]
      await nft.createAndInitializePoolIfNecessary(
        t0.target.toString(), t1.target.toString(),
        w0.target.toString(), w1.target.toString(),
        FeeAmount.MEDIUM, encodePriceSqrt(1n, 1n)
      )
      await t0.approve(nft.target, ethers.MaxUint256)
      await t1.approve(nft.target, ethers.MaxUint256)
      await nft.mint({
        token0: t0.target.toString(), token1: t1.target.toString(),
        tickLower: getMinTick(TS), tickUpper: getMaxTick(TS),
        amount0Desired: expandTo18Decimals(1000), amount1Desired: expandTo18Decimals(1000),
        amount0Min: 0, amount1Min: 0,
        recipient: wallet.address, deadline: BigInt(now + 3600), fee: FeeAmount.MEDIUM,
      })
      const pool = await factory.getPool(t0.target.toString(), t1.target.toString(), FeeAmount.MEDIUM)
      // The oracle prices over a TWAP window, so the pool needs an observation ring that reaches
      // back that far: grow the ring (anyone can) and let the window elapse once.
      await (await ethers.getContractAt('contracts/interfaces/IUniswapV3Pool.sol:IUniswapV3Pool', pool)).increaseObservationCardinalityNext(16)
      await time.increase(TWAP_WINDOW)
      return pool
    }
    const seedPool = () => seedPoolWith(collat, tokens[4])
    const seedThirdPool = () => seedPoolWith(third, tokens[5])

    return { tokens, mm, oracle, factory, router, converter, weth9, nft, base, collat, third, collat223, wallet, other, orderParams, whitelistId, now, seedPool, seedThirdPool, TWAP_WINDOW }
  }

  describe('token lists', () => {
    it('addTokenlist is deterministic and readable', async () => {
      const { mm, base, collat } = await loadFixture(fx)
      const list = [base.target.toString(), collat.target.toString()]
      const id = await predictTokenListsID(list, false)
      expect(await mm.getTokenlist(id)).to.deep.eq(list)
    })

    it('re-adding the same list is a no-op and keeps the same id', async () => {
      const { mm, base, collat } = await loadFixture(fx)
      const list = [base.target.toString(), collat.target.toString()]
      const id = await predictTokenListsID(list, false)
      await expect(mm.addTokenlist(list, false)).to.not.be.reverted
      expect(await mm.getTokenlist(id)).to.deep.eq(list)
    })

    it('a different standard flag yields a different list id', async () => {
      const { mm, base, collat } = await loadFixture(fx)
      const list = [base.target.toString(), collat.target.toString()]
      expect(await predictTokenListsID(list, false)).to.not.eq(
        await predictTokenListsID(list, true)
      )
    })
  })

  describe('createOrder validation', () => {
    it('rejects leverage of 1 or less', async () => {
      const { mm, orderParams } = await loadFixture(fx)
      await expect(mm.createOrder({ ...orderParams, leverage: 1n })).to.be.reverted
      await expect(mm.createOrder({ ...orderParams, leverage: 0n })).to.be.reverted
    })

    it('rejects a deadline in the past', async () => {
      const { mm, orderParams, now } = await loadFixture(fx)
      await expect(mm.createOrder({ ...orderParams, deadline: BigInt(now - 1) })).to.be.reverted
    })

    it('creates an order owned by the caller and increments the index', async () => {
      const { mm, orderParams, wallet } = await loadFixture(fx)
      expect(await mm.orderIndex()).to.eq(0n)
      await mm.createOrder(orderParams)
      expect(await mm.orderIndex()).to.eq(1n)
      const order = await mm.orders(0)
      expect(order.owner).to.eq(wallet.address)
      expect(order.balance).to.eq(0n)
    })
  })

  describe('order access control', () => {
    async function withOrder() {
      const c = await loadFixture(fx)
      await c.mm.createOrder(c.orderParams)
      return c
    }

    it('only the owner can change the alive status', async () => {
      const { mm, other } = await withOrder()
      await expect(mm.connect(other).setOrderStatus(0, false)).to.be.reverted
      await expect(mm.setOrderStatus(0, false)).to.not.be.reverted
    })

    it('only the owner can set collaterals', async () => {
      const { mm, other, collat } = await withOrder()
      await expect(mm.connect(other).orderSetCollaterals(0, [collat.target.toString()])).to.be.reverted
    })

    it('only the owner can deposit into the order', async () => {
      const { mm, other, base } = await withOrder()
      await base.transfer(other.address, expandTo18Decimals(1))
      await base.connect(other).approve(mm.target, ethers.MaxUint256)
      await expect(mm.connect(other).orderDepositToken(0, expandTo18Decimals(1))).to.be.reverted
    })

    it('only the owner can withdraw from the order', async () => {
      const { mm, other } = await withOrder()
      await expect(mm.connect(other).orderWithdraw(0, 1n)).to.be.reverted
    })
  })

  describe('order balance accounting', () => {
    async function funded() {
      const c = await loadFixture(fx)
      await c.mm.createOrder(c.orderParams)
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      return c
    }

    it('deposit credits the order and moves the tokens', async () => {
      const { mm, base } = await funded()
      const amt = expandTo18Decimals(10)
      const before = await base.balanceOf(mm.target)
      await mm.orderDepositToken(0, amt)
      expect((await mm.orders(0)).balance).to.eq(amt)
      expect(await base.balanceOf(mm.target)).to.eq(before + amt)
    })

    it('withdraw returns funds and debits the order', async () => {
      const { mm, base, wallet } = await funded()
      const amt = expandTo18Decimals(10)
      await mm.orderDepositToken(0, amt)
      const before = await base.balanceOf(wallet.address)
      await mm.orderWithdraw(0, amt / 2n)
      expect((await mm.orders(0)).balance).to.eq(amt / 2n)
      expect(await base.balanceOf(wallet.address)).to.eq(before + amt / 2n)
    })

    it('cannot withdraw more than the order balance', async () => {
      const { mm } = await funded()
      const amt = expandTo18Decimals(10)
      await mm.orderDepositToken(0, amt)
      await expect(mm.orderWithdraw(0, amt + 1n)).to.be.reverted
    })

    it('draining twice is rejected', async () => {
      const { mm } = await funded()
      const amt = expandTo18Decimals(10)
      await mm.orderDepositToken(0, amt)
      await mm.orderWithdraw(0, amt)
      await expect(mm.orderWithdraw(0, amt)).to.be.reverted
    })
  })

  describe('ERC-223 deposit surface', () => {
    it('DOCUMENTS: tokenReceived is unauthenticated - anyone can credit an arbitrary user', async () => {
      const { mm, other, wallet } = await loadFixture(fx)
      // msg.sender becomes the "asset", so a direct EOA call only credits a worthless asset key.
      // It is still an unauthenticated write to accounting state and should be restricted to the
      // module's own known tokens, as Dex223Pool.tokenReceived now is.
      await mm.connect(other).tokenReceived(wallet.address, expandTo18Decimals(5), '0x')
      expect(await mm.erc223deposit(wallet.address, other.address)).to.eq(expandTo18Decimals(5))
    })

    it('withdraw223 clears the credit before transferring (no double withdraw)', async () => {
      const { mm, other, wallet } = await loadFixture(fx)
      await mm.connect(other).tokenReceived(wallet.address, expandTo18Decimals(5), '0x')
      // `other` is an EOA, not a token, so the transfer call fails and the whole withdrawal reverts;
      // the credit must survive intact rather than being zeroed by a partial execution.
      await expect(mm.withdraw223(other.address)).to.be.reverted
      expect(await mm.erc223deposit(wallet.address, other.address)).to.eq(expandTo18Decimals(5))
    })

    it('withdraw223 rejects an empty balance', async () => {
      const { mm, other } = await loadFixture(fx)
      await expect(mm.withdraw223(other.address)).to.be.reverted
    })
  })

  describe('loans (takeLoan)', () => {
    async function ready() {
      const c = await loadFixture(fx)
      const pool = await c.seedPool()
      await c.mm.createOrder(c.orderParams)
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      return { ...c, pool }
    }

    it('the oracle can price the seeded pool', async () => {
      const { oracle, base, collat, pool } = await ready()
      const [addr, liq] = await oracle.findPoolWithHighestLiquidity(collat.target, base.target)
      expect(addr.toLowerCase()).to.eq(pool.toLowerCase())
      expect(liq).to.be.greaterThan(0n)
    })

    it('opens a position and records it', async () => {
      const { mm, wallet } = await ready()
      expect(await mm.positionIndex()).to.eq(0n)
      await mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await mm.orderTerms(0))
      expect(await mm.positionIndex()).to.eq(1n)
      const pos = await mm.positions(0)
      expect(pos.owner).to.eq(wallet.address)
      expect(pos.open).to.eq(true)
      expect((await mm.order_status(0)).positions).to.eq(1n)
    })

    it('debits the order balance by the loan amount', async () => {
      const { mm } = await ready()
      const before = (await mm.orders(0)).balance
      await mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await mm.orderTerms(0))
      expect((await mm.orders(0)).balance).to.eq(before - expandTo18Decimals(1))
    })

    it('rejects a loan below minLoan', async () => {
      const c = await loadFixture(fx)
      await c.seedPool()
      await c.mm.createOrder({ ...c.orderParams, minLoan: expandTo18Decimals(5) })
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      await expect(c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))).to.be.reverted
    })

    it('rejects a loan exceeding the order balance', async () => {
      const { mm } = await ready()
      await expect(mm.takeLoan(0, expandTo18Decimals(1000), 0, expandTo18Decimals(1), await mm.orderTerms(0))).to.be.reverted
    })

    it('rejects a loan that breaches the leverage limit', async () => {
      const { mm } = await ready()
      // leverage 5: a 50e18 loan against 1e18 collateral is 51x
      await expect(mm.takeLoan(0, expandTo18Decimals(50), 0, expandTo18Decimals(1), await mm.orderTerms(0))).to.be.reverted
    })

    it('does not round the leverage ratio down (5x order, 1 collateral: 4.5 loan is 5.5x)', async () => {
      const { mm } = await ready()
      // The old check computed uint8((1 + 4.5) / 1) = 5 and let this through.
      await expect(mm.takeLoan(0, expandTo18Decimals(45) / 10n, 0, expandTo18Decimals(1), await mm.orderTerms(0)))
        .to.be.revertedWith('MM15')
      // Comfortably within 5x: (1 + 3.9) / 1 = 4.9x.
      await mm.takeLoan(0, expandTo18Decimals(39) / 10n, 0, expandTo18Decimals(1), await mm.orderTerms(0))
      expect((await mm.positions(0)).open).to.eq(true)
    })

    it('rejects a loan with zero collateral instead of dividing by zero', async () => {
      const { mm } = await ready()
      // The oracle refuses the quote first; the module keeps its own guard in case that changes.
      await expect(mm.takeLoan(0, expandTo18Decimals(1), 0, 0n, await mm.orderTerms(0))).to.be.revertedWith('Oracle: zero amount')
    })

    it('two sequential loans get distinct position ids', async () => {
      const { mm } = await ready()
      await mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await mm.orderTerms(0))
      await mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await mm.orderTerms(0))
      expect(await mm.positionIndex()).to.eq(2n)
      expect((await mm.positions(0)).owner).to.not.eq(ethers.ZeroAddress)
      expect((await mm.positions(1)).owner).to.not.eq(ethers.ZeroAddress)
      expect((await mm.order_status(0)).positions).to.eq(2n)
    })
  })

  describe('collateral with a different number of decimals (USDC loan, WETH collateral)', () => {
    // The base asset behaves like USDC (6 decimals) and the collateral like WETH (18): one whole
    // collateral token is worth 2,600 * 10^6 base units, a raw price of 2.6e-9 (or 3.8e8 the other
    // way round, depending on which token the pool sorts first). The old oracle cut amounts to five
    // digits before applying the raw price and valued such collateral at 0, so takeLoan reverted
    // with "Collateral error" (Sepolia order #1, 2026-10-09).
    const USDC = (n: bigint) => n * 10n ** 6n
    const ONE = expandTo18Decimals(1)

    // Run once with the fixture's roles and once with them swapped, so the collateral is the pool's
    // token0 in one run and its token1 in the other. The old oracle only got one of the two right.
    for (const swapRoles of [false, true]) {
      describe(swapRoles ? 'collateral sorted the other way' : 'fixture token order', () => {
        async function ready() {
          const c0 = await loadFixture(fx)
          const [base, collat] = swapRoles ? [c0.collat, c0.base] : [c0.base, c0.collat]
          const [baseTwin, collatTwin] = swapRoles ? [c0.tokens[4], c0.tokens[3]] : [c0.tokens[3], c0.tokens[4]]
          const c = { ...c0, base, collat }
          const TS = TICK_SPACINGS[FeeAmount.MEDIUM]
          const baseIs0 = base.target.toString().toLowerCase() < collat.target.toString().toLowerCase()
          const [t0, t1] = baseIs0 ? [base, collat] : [collat, base]
          const [w0, w1] = baseIs0 ? [baseTwin, collatTwin] : [collatTwin, baseTwin]
          // price = token1 per token0, in base units
          const sqrt = baseIs0 ? encodePriceSqrt(ONE, USDC(2600n)) : encodePriceSqrt(USDC(2600n), ONE)
          await c.nft.createAndInitializePoolIfNecessary(t0.target.toString(), t1.target.toString(),
            w0.target.toString(), w1.target.toString(), FeeAmount.MEDIUM, sqrt)
          await t0.approve(c.nft.target, ethers.MaxUint256)
          await t1.approve(c.nft.target, ethers.MaxUint256)
          // 1,000 collateral and 2.6M base
          const [a0, a1] = baseIs0 ? [USDC(2600000n), ONE * 1000n] : [ONE * 1000n, USDC(2600000n)]
          await c.nft.mint({
            token0: t0.target.toString(), token1: t1.target.toString(),
            tickLower: getMinTick(TS), tickUpper: getMaxTick(TS),
            amount0Desired: a0, amount1Desired: a1, amount0Min: 0, amount1Min: 0,
            recipient: c.wallet.address, deadline: BigInt((await time.latest()) + 3600), fee: FeeAmount.MEDIUM,
          })
          const pool = await c.factory.getPool(t0.target.toString(), t1.target.toString(), FeeAmount.MEDIUM)
          await (await ethers.getContractAt('contracts/interfaces/IUniswapV3Pool.sol:IUniswapV3Pool', pool)).increaseObservationCardinalityNext(16)
          await time.increase(c.TWAP_WINDOW)

          // The fixture's token list already holds both tokens, so it whitelists either role.
          await c.mm.createOrder({
            ...c.orderParams, asset: base.target.toString(), collateral: [collat.target.toString()],
            liquidationRewardAsset: base.target.toString(), liquidationRewardAmount: USDC(1n),
          })
          await c.mm.setOrderStatus(0, true)
          await base.approve(c.mm.target, ethers.MaxUint256)
          await collat.approve(c.mm.target, ethers.MaxUint256)
          await c.mm.orderDepositToken(0, USDC(100000n))
          return c
        }

        it('values one collateral token at 2,600 base units, both ways', async () => {
          const { oracle, base, collat } = await ready()
          expect(await oracle.getAmountOut(base.target, collat.target, ONE)).to.be.closeTo(USDC(2600n), USDC(2600n) / 5000n)
          expect(await oracle.getAmountOut(collat.target, base.target, USDC(2600n))).to.be.closeTo(ONE, ONE / 5000n)
        })

        it('lends up to the order leverage against it and keeps the position solvent', async () => {
          const { mm } = await ready()
          // (2,600 + 10,000) / 2,600 < 5x
          await mm.takeLoan(0, USDC(10000n), 0, ONE, await mm.orderTerms(0))
          const [debt, value] = await mm.getPositionStatus(0)
          expect(debt).to.eq(USDC(10000n))
          expect(value).to.be.closeTo(USDC(12600n), USDC(2600n) / 5000n)
          expect(await mm.subjectToLiquidation(0)).to.eq(false)
        })

        it('refuses a loan past the order leverage', async () => {
          const { mm } = await ready()
          // (2,600 + 10,500) / 2,600 > 5x
          await expect(mm.takeLoan(0, USDC(10500n), 0, ONE, await mm.orderTerms(0))).to.be.revertedWith('MM15')
        })
      })
    }
  })

  describe('tokens that return no value, like mainnet USDT (bounty #56)', () => {
    // USDT returns nothing from transfer, transferFrom and approve, and refuses to change a non-zero
    // allowance to another non-zero value. The module called these through the bool-returning
    // interface, so USDT that reached a position through a swap could not be traded back, sold by a
    // liquidation, withdrawn or closed out: it stayed in the module for good.
    const ONE = expandTo18Decimals(1)

    async function usdtPosition() {
      const c = await loadFixture(fx)
      await c.seedPool()
      const usdt = await (await ethers.getContractFactory('TestUSDTLike')).deploy(expandTo18Decimals(10_000_000))
      const usdt223 = (await c.converter.predictWrapperAddress(usdt.target, true)).toString()
      const base = c.base.target.toString(), u = usdt.target.toString(), base223 = c.tokens[3].target.toString()
      const baseIs0 = base.toLowerCase() < u.toLowerCase()
      const [t0, t1] = baseIs0 ? [base, u] : [u, base]
      const [w0, w1] = baseIs0 ? [base223, usdt223] : [usdt223, base223]
      await c.nft.createAndInitializePoolIfNecessary(t0, t1, w0, w1, FeeAmount.MEDIUM, encodePriceSqrt(1n, 1n))
      await usdt.approve(c.nft.target, ethers.MaxUint256)
      const TS = TICK_SPACINGS[FeeAmount.MEDIUM]
      await c.nft.mint({
        token0: t0, token1: t1, tickLower: getMinTick(TS), tickUpper: getMaxTick(TS),
        amount0Desired: expandTo18Decimals(1000), amount1Desired: expandTo18Decimals(1000), amount0Min: 0, amount1Min: 0,
        recipient: c.wallet.address, deadline: BigInt((await time.latest()) + 3600), fee: FeeAmount.MEDIUM,
      })
      const pool = await c.factory.getPool(t0, t1, FeeAmount.MEDIUM)
      await (await ethers.getContractAt('contracts/interfaces/IUniswapV3Pool.sol:IUniswapV3Pool', pool)).increaseObservationCardinalityNext(16)
      await time.increase(c.TWAP_WINDOW)

      const list = [base, c.collat.target.toString(), u]
      await c.mm.addTokenlist(list, false)
      await c.mm.createOrder({ ...c.orderParams, whitelistId: predictTokenListsID(list, false), interestRate: 10000n, duration: BigInt(365 * DAY) })
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      await c.mm.takeLoan(0, ONE, 0, ONE, await c.mm.orderTerms(0))
      // The borrower trades half the loan into USDT.
      await c.mm.marginSwap(0, 0, 0, 2, ONE / 2n, u, FeeAmount.MEDIUM, 0, 0)
      const assets = await c.mm.getPositionAssets(0)
      expect(assets[2]).to.eq(u)
      return { ...c, usdt, pool, baseIs0 }
    }

    it('the owner can trade USDT back into the base asset', async () => {
      const c = await usdtPosition()
      const held = (await c.mm.getPositionBalances(0))[2]
      await c.mm.marginSwap(0, 2, 2, 0, held, c.base.target, FeeAmount.MEDIUM, 0, 0)
      expect((await c.mm.getPositionAssets(0)).length).to.eq(2)
    })

    it('a liquidation sells the USDT', async () => {
      const c = await usdtPosition()
      await time.increase(26 * DAY)                                 // inside the buffer
      await c.mm.connect(c.other).liquidate(0, c.other.address)
      await time.increase(60)
      await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.emit(c.mm, 'Liquidation')
      expect(await c.usdt.balanceOf(c.mm.target)).to.eq(0n)
    })

    it('the owner can close the position and withdraw what is left', async () => {
      const c = await usdtPosition()
      await c.mm.positionClose(0, true)
      expect((await c.mm.positions(0)).open).to.eq(false)
      expect(await c.usdt.balanceOf(c.mm.target)).to.eq(0n)
    })

    it('on a fixed list, a sale naming another token than the one at that index is refused', async () => {
      const c = await usdtPosition()
      const id = await c.mm.getAssetId(0, c.usdt.target)
      const held = (await c.mm.getPositionBalances(0))[Number(id)]
      const sell = (listId: number) => c.mm.marginSwap(0, id, listId, 0, held, c.base.target, FeeAmount.MEDIUM, 0, 0)
      await expect(sell(1)).to.be.reverted
      await expect(sell(2)).to.emit(c.mm, 'MarginSwap')
    })

    it('USDT can be deposited into a position and lent', async () => {
      const c = await usdtPosition()
      await c.usdt.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.positionDeposit(0, c.usdt.target, 2, ONE / 10n)
      // An order lending USDT itself.
      const list = [c.usdt.target.toString(), c.base.target.toString()]
      await c.mm.addTokenlist(list, false)
      await c.mm.createOrder({ ...c.orderParams, whitelistId: predictTokenListsID(list, false), asset: c.usdt.target.toString(),
        collateral: [c.base.target.toString()], liquidationRewardAsset: c.usdt.target.toString() })
      await c.mm.setOrderStatus(1, true)
      await c.mm.orderDepositToken(1, expandTo18Decimals(10))
      await c.mm.orderWithdraw(1, expandTo18Decimals(1))
      await c.mm.takeLoan(1, ONE, 0, ONE, await c.mm.orderTerms(1))
      expect((await c.mm.getPositionAssets(1))[0]).to.eq(c.usdt.target)
    })

    it('a partial fill leaves no allowance that would block the next sale of the token', async () => {
      const c = await usdtPosition()
      const held = (await c.mm.getPositionBalances(0))[2]
      // Selling USDT moves the price one way; stop it a hair from where it is so only part fills.
      const pool = await ethers.getContractAt('contracts/interfaces/IUniswapV3Pool.sol:IUniswapV3Pool', c.pool)
      const sqrtP = (await pool.slot0()).sqrtPriceX96
      const usdtIs0 = !c.baseIs0
      const limit = usdtIs0 ? sqrtP * 99999n / 100000n : sqrtP * 100001n / 100000n
      await c.mm.marginSwap(0, 2, 2, 0, held, c.base.target, FeeAmount.MEDIUM, 0, limit)
      const left = (await c.mm.getPositionBalances(0))[2]
      expect(left, 'partially filled').to.be.gt(0n)
      expect(await c.usdt.allowance(c.mm.target, c.router.target)).to.eq(0n)
      // The next sale of the token still goes through.
      await c.mm.marginSwap(0, 2, 2, 0, left, c.base.target, FeeAmount.MEDIUM, 0, 0)
    })
  })

  describe('takeLoan reentrancy (position id must be claimed before external calls)', () => {
    it('a re-entering collateral token gets a fresh position id, not a colliding one', async () => {
      const { mm, oracle, wallet, now } = await loadFixture(fx)

      // Same token as base asset AND collateral, so no pool/oracle lookup is needed
      // (_getEquivalentInBaseAsset short-circuits and subjectToLiquidation's asset loop is empty).
      const evil = await (await ethers.getContractFactory('ReentrantCollateralToken')).deploy()
      const evilAddr = await evil.getAddress()

      await mm.addTokenlist([evilAddr], false)
      const whitelistId = await predictTokenListsID([evilAddr], false)

      await mm.createOrder({
        whitelistId,
        interestRate: 10n,
        duration: BigInt(30 * DAY),
        minLoan: 1n,
        liquidationRewardAmount: 0n,
        liquidationRewardAsset: evilAddr,
        asset: evilAddr,
        deadline: BigInt(now + 365 * DAY),
        currencyLimit: 5n,
        leverage: 200n,
        oracle: await oracle.getAddress(),
        collateral: [evilAddr],
      })
      await mm.setOrderStatus(0, true)

      // fund the lender side and the attacker (the token itself funds its nested call)
      await evil.mint(wallet.address, expandTo18Decimals(1000))
      await evil.mint(evilAddr, expandTo18Decimals(1000))
      await evil.approve(mm.target, ethers.MaxUint256)
      await mm.orderDepositToken(0, expandTo18Decimals(500))

      const balBefore = (await mm.orders(0)).balance
      await evil.arm(mm.target, 0, expandTo18Decimals(1), expandTo18Decimals(1))

      await mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await mm.orderTerms(0))

      expect(await evil.reentered(), 'the token did not re-enter - test proves nothing').to.eq(true)

      // The id must have been claimed before the external call, so the nested takeLoan saw a
      // different positionIndex than the outer one started with.
      const idxSeenByInner = await evil.innerPositionIndexBefore()
      expect(idxSeenByInner, 'nested call reused the outer position id').to.eq(1n)

      if (await evil.innerSucceeded()) {
        // both positions exist independently, and the order was debited for both loans
        expect(await mm.positionIndex()).to.eq(2n)
        const outer = await mm.positions(0)
        const inner = await mm.positions(1)
        expect(outer.owner).to.eq(wallet.address)
        expect(inner.owner).to.eq(evilAddr)
        expect(outer.owner).to.not.eq(inner.owner)
        expect((await mm.orders(0)).balance).to.eq(balBefore - expandTo18Decimals(2))
      } else {
        // nested call rejected outright - also acceptable, but the outer must remain intact
        expect(await mm.positionIndex()).to.eq(1n)
        expect((await mm.positions(0)).owner).to.eq(wallet.address)
      }
    })
  })

  describe('reentrancy guard', () => {
    it('blocks a nested takeLoan with REENTRANCY', async () => {
      const { mm, oracle, wallet, now } = await loadFixture(fx)
      const evil = await (await ethers.getContractFactory('ReentrantCollateralToken')).deploy()
      const evilAddr = await evil.getAddress()

      await mm.addTokenlist([evilAddr], false)
      await mm.createOrder({
        whitelistId: await predictTokenListsID([evilAddr], false),
        interestRate: 10n, duration: BigInt(30 * DAY), minLoan: 1n,
        liquidationRewardAmount: 0n, liquidationRewardAsset: evilAddr, asset: evilAddr,
        deadline: BigInt(now + 365 * DAY), currencyLimit: 5n, leverage: 200n,
        oracle: await oracle.getAddress(), collateral: [evilAddr],
      })
      await mm.setOrderStatus(0, true)
      await evil.mint(wallet.address, expandTo18Decimals(1000))
      await evil.mint(evilAddr, expandTo18Decimals(1000))
      await evil.approve(mm.target, ethers.MaxUint256)
      await mm.orderDepositToken(0, expandTo18Decimals(500))

      const balBefore = (await mm.orders(0)).balance
      await evil.arm(mm.target, 0, expandTo18Decimals(1), expandTo18Decimals(1))
      await mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await mm.orderTerms(0))

      expect(await evil.reentered(), 'the token never re-entered').to.eq(true)
      expect(await evil.innerSucceeded(), 'nested takeLoan executed despite the guard').to.eq(false)
      // Revert strings are kept on MarginModule now that the test scaffolding lives in its own
      // file (contracts/test/MarginModuleTestHelpers.sol), so the reason must come through.
      expect(await evil.innerError()).to.eq('MM01')

      // exactly one position, one loan drawn
      expect(await mm.positionIndex()).to.eq(1n)
      expect((await mm.orders(0)).balance).to.eq(balBefore - expandTo18Decimals(1))
      expect((await mm.order_status(0)).positions).to.eq(1n)
    })

    it('the guard is released so later calls still work', async () => {
      const { mm, seedPool, base, collat, orderParams } = await loadFixture(fx)
      await seedPool()
      await mm.createOrder(orderParams)
      await mm.setOrderStatus(0, true)
      await base.approve(mm.target, ethers.MaxUint256)
      await collat.approve(mm.target, ethers.MaxUint256)
      await mm.orderDepositToken(0, expandTo18Decimals(100))
      await mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await mm.orderTerms(0))
      await mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await mm.orderTerms(0))
      expect(await mm.positionIndex()).to.eq(2n)
      await expect(mm.orderWithdraw(0, expandTo18Decimals(1))).to.not.be.reverted
    })
  })

  describe('liquidation', () => {
    // Base asset, collateral and liquidation reward are all the same malicious token, so the position
    // needs no oracle pricing (_getEquivalentInBaseAsset short-circuits, and subjectToLiquidation's
    // asset loop is empty). Debt then grows purely with time via calculateDebtAmount.
    async function liquidatable(rewardAmount: bigint) {
      const { mm, oracle, wallet, other, now } = await loadFixture(fx)
      const evil = await (await ethers.getContractFactory('ReentrantCollateralToken')).deploy()
      const evilAddr = await evil.getAddress()

      await mm.addTokenlist([evilAddr], false)
      await mm.createOrder({
        whitelistId: await predictTokenListsID([evilAddr], false),
        interestRate: 10000n,            // debt doubles every 30 days
        duration: BigInt(3650 * DAY),
        minLoan: 1n,
        liquidationRewardAmount: rewardAmount,
        liquidationRewardAsset: evilAddr,
        asset: evilAddr,
        deadline: BigInt(now + 3650 * DAY),
        currencyLimit: 5n,
        leverage: 200n,
        oracle: await oracle.getAddress(),
        collateral: [evilAddr],
      })
      await mm.setOrderStatus(0, true)
      await evil.mint(wallet.address, expandTo18Decimals(1000))
      await evil.approve(mm.target, ethers.MaxUint256)
      await mm.orderDepositToken(0, expandTo18Decimals(500))

      await mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await mm.orderTerms(0))
      expect(await mm.subjectToLiquidation(0)).to.eq(false)

      // let interest accrue past the collateral
      await time.increase(90 * DAY)
      expect(await mm.subjectToLiquidation(0), 'position should now be underwater').to.eq(true)
      return { mm, evil, evilAddr, wallet, other }
    }

    it('first liquidate() freezes the position rather than closing it', async () => {
      const { mm, wallet } = await liquidatable(0n)
      await mm.liquidate(0, wallet.address)
      const pos = await mm.positions(0)
      expect(pos.open, 'freeze must not close the position').to.eq(true)
      expect(pos.liquidator).to.eq(wallet.address)
      expect(pos.frozenTime).to.be.greaterThan(0n)
    })

    it('freeze and liquidate in the same block is rejected', async () => {
      const { mm, evil, wallet } = await liquidatable(0n)
      // Both calls in ONE transaction so they share a block: the first freezes (frozenTime ==
      // block.timestamp) and the second must fail `frozenTime < block.timestamp`. Two separate test
      // transactions cannot exercise this, because hardhat mines a fresh block per transaction.
      await expect(evil.liquidateTwice(mm.target, 0, wallet.address)).to.be.reverted
      expect((await mm.positions(0)).open, 'position must be untouched').to.eq(true)
    })

    it('closes the position and releases the order slot', async () => {
      const { mm, wallet } = await liquidatable(0n)
      await mm.liquidate(0, wallet.address)
      await time.increase(60)
      await mm.liquidate(0, wallet.address)
      const pos = await mm.positions(0)
      expect(pos.open).to.eq(false)
      expect((await mm.order_status(0)).positions).to.eq(0n)
    })

    it('a malicious reward asset cannot collect the liquidation reward twice', async () => {
      const reward = expandTo18Decimals(1) / 2n
      const { mm, evil, wallet } = await liquidatable(reward)

      await mm.liquidate(0, wallet.address)
      await time.increase(60)

      // the reward asset re-enters liquidate() from inside its own transfer()
      await evil.armLiquidate(mm.target, 0, wallet.address)
      await mm.liquidate(0, wallet.address)

      expect(await evil.reentered(), 'reward transfer never re-entered - test proves nothing').to.eq(true)
      expect(await evil.innerSucceeded(), 'nested liquidate() succeeded - reward drained').to.eq(false)
      expect(await evil.rewardTransfers(), 'reward paid more than once').to.eq(1n)
      expect((await mm.positions(0)).open).to.eq(false)
      expect((await mm.order_status(0)).positions).to.eq(0n)
    })

    it('subjectToLiquidationExtended works for a zero-interest position (no division by zero)', async () => {
      const c = await loadFixture(fx)
      await c.seedPool()
      await c.mm.createOrder({ ...c.orderParams, interestRate: 0n })
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))

      // Used to revert: (value - debt) * ... / (interest * initialBalance) with interest == 0.
      const [liquidatable, , , liquidated, insolvencyAt] = await c.mm.subjectToLiquidationExtended(0)
      expect(liquidatable).to.eq(false)
      expect(liquidated).to.eq(false)
      expect(insolvencyAt, '0 means interest alone never makes it insolvent').to.eq(0n)
    })

    it('subjectToLiquidationExtended projects the insolvency time for an interest-bearing position', async () => {
      const c = await loadFixture(fx)
      await c.seedPool()
      await c.mm.createOrder({ ...c.orderParams, interestRate: 5000n, duration: BigInt(365 * DAY) })
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))

      // Holds ~2 of value against a debt of 1 growing 0.5 per 30 days. The liquidation threshold is
      // the debt plus the 10% maintenance margin, so it starts at 1.1 and grows 0.55 per 30 days:
      // it reaches 2 after 0.9 / 0.55 periods, about 49 days.
      const [isLiquidatable, , , , insolvencyAt] = await c.mm.subjectToLiquidationExtended(0)
      expect(isLiquidatable).to.eq(false)
      const now = BigInt(await time.latest())
      expect(insolvencyAt).to.be.closeTo(now + BigInt(49 * DAY), BigInt(DAY))

      // Once underwater there is nothing left to project.
      await time.increase(90 * DAY)
      const [nowLiquidatable, , , , later] = await c.mm.subjectToLiquidationExtended(0)
      expect(nowLiquidatable).to.eq(true)
      expect(later).to.eq(0n)
    })
  })

  describe('positionClose', () => {
    // Same single-token setup: base == collateral == reward, so no oracle pricing is involved.
    async function openPosition(rewardAmount: bigint, interest = 10n) {
      const { mm, oracle, wallet, other, now } = await loadFixture(fx)
      const tok = await (await ethers.getContractFactory('ReentrantCollateralToken')).deploy()
      const tokAddr = await tok.getAddress()

      await mm.addTokenlist([tokAddr], false)
      await mm.createOrder({
        whitelistId: await predictTokenListsID([tokAddr], false),
        interestRate: interest, duration: BigInt(3650 * DAY), minLoan: 1n,
        liquidationRewardAmount: rewardAmount, liquidationRewardAsset: tokAddr, asset: tokAddr,
        deadline: BigInt(now + 3650 * DAY), currencyLimit: 5n, leverage: 200n,
        oracle: await oracle.getAddress(), collateral: [tokAddr],
      })
      await mm.setOrderStatus(0, true)
      await tok.mint(wallet.address, expandTo18Decimals(1000))
      await tok.approve(mm.target, ethers.MaxUint256)
      await mm.orderDepositToken(0, expandTo18Decimals(500))
      await mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await mm.orderTerms(0))
      return { mm, tok, tokAddr, wallet, other }
    }

    it('only the position owner may close it before the deadline', async () => {
      const { mm, other } = await openPosition(0n)
      await expect(mm.connect(other).positionClose(0, false)).to.be.reverted
      await expect(mm.positionClose(0, false)).to.not.be.reverted
    })

    it('closes the position and frees the order slot', async () => {
      const { mm } = await openPosition(0n)
      expect((await mm.order_status(0)).positions).to.eq(1n)
      await mm.positionClose(0, false)
      expect((await mm.positions(0)).open).to.eq(false)
      expect((await mm.order_status(0)).positions).to.eq(0n)
    })

    it('repays the loan back into the order balance', async () => {
      const { mm } = await openPosition(0n)
      const before = (await mm.orders(0)).balance
      await mm.positionClose(0, false)
      // principal + accrued interest returns to the lender
      expect((await mm.orders(0)).balance).to.be.gte(before + expandTo18Decimals(1))
    })

    it('pays the liquidation reward back to the closer', async () => {
      const reward = expandTo18Decimals(1) / 4n
      const { mm, tok, wallet } = await openPosition(reward)
      const before = await tok.balanceOf(wallet.address)
      await mm.positionClose(0, false)
      expect(await tok.balanceOf(wallet.address)).to.eq(before + reward)
    })

    it('cannot be closed twice', async () => {
      const { mm } = await openPosition(0n)
      await mm.positionClose(0, false)
      await expect(mm.positionClose(0, false)).to.be.reverted
    })

    it('cannot close a position that is subject to liquidation', async () => {
      const { mm } = await openPosition(0n, 10000n)
      await time.increase(90 * DAY)
      expect(await mm.subjectToLiquidation(0)).to.eq(true)
      // reverts on `require(subjectToLiquidation(...) == false, "Subject to liquidation")`; the message
      // itself is erased by debug.revertStrings: "strip" on this file, so only the revert is assertable
      await expect(mm.positionClose(0, false)).to.be.reverted
    })

    it('cannot close a frozen position while it is still liquidatable', async () => {
      const { mm, wallet } = await openPosition(0n, 10000n)
      await time.increase(90 * DAY)
      await mm.liquidate(0, wallet.address)   // freezes
      expect((await mm.positions(0)).frozenTime).to.be.greaterThan(0n)
      // The freeze itself no longer blocks closing (see "liquidation safety" below); the position
      // is still underwater, and that does.
      await expect(mm.positionClose(0, false)).to.be.revertedWith('MM30')
    })

    it('autoWithdraw returns the remaining assets to the owner', async () => {
      const { mm, tok, wallet } = await openPosition(0n)
      const before = await tok.balanceOf(wallet.address)
      await mm.positionClose(0, true)
      expect(await tok.balanceOf(wallet.address), 'owner should get leftovers back').to.be.gt(before)
      expect((await mm.positions(0)).open).to.eq(false)
    })
  })

  describe('marginSwap', () => {
    // Needs two distinct assets and a real pool, so this uses the seeded base/collateral pool.
    async function positionWithTwoAssets() {
      const c = await loadFixture(fx)
      await c.seedPool()
      await c.mm.createOrder(c.orderParams)
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))
      // assets[0] = base (loan), assets[1] = collateral
      const assets = await c.mm.getPositionAssets(0)
      expect(assets.length).to.eq(2)
      // tokenlist order is [base, collat]
      const idBase = 0n
      const idCollat = 1n
      return { ...c, idBase, idCollat }
    }

    it('the position holds both the loan and the collateral asset', async () => {
      const { mm, base, collat } = await positionWithTwoAssets()
      const assets = await mm.getPositionAssets(0)
      const balances = await mm.getPositionBalances(0)
      expect(assets[0]).to.eq(base.target)
      expect(assets[1]).to.eq(collat.target)
      expect(balances[0]).to.eq(expandTo18Decimals(1))
      expect(balances[1]).to.eq(expandTo18Decimals(1))
    })

    it('rejects a caller who is neither the owner nor the liquidator', async () => {
      const { mm, other, base, idBase, idCollat } = await positionWithTwoAssets()
      await expect(
        mm.connect(other).marginSwap(0, 1, idCollat, idBase, expandTo18Decimals(1) / 10n,
          base.target, FeeAmount.MEDIUM, 0, 0)
      ).to.be.reverted
    })

    it('rejects swapping more than the position holds', async () => {
      const { mm, base, idBase, idCollat } = await positionWithTwoAssets()
      await expect(
        mm.marginSwap(0, 1, idCollat, idBase, expandTo18Decimals(100),
          base.target, FeeAmount.MEDIUM, 0, 0)
      ).to.be.reverted
    })

    it('rejects a fee tier with no pool', async () => {
      const { mm, base, idBase, idCollat } = await positionWithTwoAssets()
      await expect(
        mm.marginSwap(0, 1, idCollat, idBase, expandTo18Decimals(1) / 10n,
          base.target, FeeAmount.LOW, 0, 0)   // only the MEDIUM pool was seeded
      ).to.be.reverted
    })

    it('swaps collateral into the base asset and updates both balances', async () => {
      const { mm, base, idBase, idCollat } = await positionWithTwoAssets()
      const amountIn = expandTo18Decimals(1) / 10n
      const before = await mm.getPositionBalances(0)

      await mm.marginSwap(0, 1, idCollat, idBase, amountIn, base.target, FeeAmount.MEDIUM, 0, 0)

      const after = await mm.getPositionBalances(0)
      expect(after[1], 'collateral must be debited exactly').to.eq(before[1] - amountIn)
      expect(after[0], 'base asset must increase by the swap output').to.be.gt(before[0])
    })

    it('enforces amountOutMinimum', async () => {
      const { mm, base, idBase, idCollat } = await positionWithTwoAssets()
      await expect(
        mm.marginSwap(0, 1, idCollat, idBase, expandTo18Decimals(1) / 10n,
          base.target, FeeAmount.MEDIUM, expandTo18Decimals(1000), 0)
      ).to.be.reverted
    })
  })

  describe('closing and liquidating positions that hold more than the base asset', () => {
    // base + collat + third, whitelist covers all three, pools for both non-base assets.
    async function threeAssetPosition(interestRate: bigint) {
      const c = await loadFixture(fx)
      await c.seedPool()
      await c.seedThirdPool()
      const list = [c.base.target.toString(), c.collat.target.toString(), c.third.target.toString()]
      await c.mm.addTokenlist(list, false)
      await c.mm.createOrder({
        ...c.orderParams, interestRate, duration: BigInt(365 * DAY),
        whitelistId: await predictTokenListsID(list, false),
      })
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.third.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))
      await c.mm.positionDeposit(0, c.third.target, 2, expandTo18Decimals(1))
      expect((await c.mm.getPositionAssets(0)).length).to.eq(3)
      return c
    }

    it('positionClose sells collateral when the base asset does not cover the debt', async () => {
      const c = await loadFixture(fx)
      await c.seedPool()
      // 50% per 30 days: after 30 days the debt is 1.5 base and the position holds 1 base + 1 collat.
      await c.mm.createOrder({ ...c.orderParams, interestRate: 5000n, duration: BigInt(365 * DAY) })
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))
      await time.increase(30 * DAY)

      const baseBefore = await c.base.balanceOf(c.wallet.address)
      await c.mm.positionClose(0, true)
      expect((await c.mm.positions(0)).open).to.eq(false)
      // The lender got principal plus interest back into the order.
      expect((await c.mm.orders(0)).balance).to.be.closeTo(expandTo18Decimals(100) + expandTo18Decimals(1) / 2n, expandTo18Decimals(1) / 1000n)
      // Owner received the leftover base (≈1 + 0.997 - 1.5) plus the liquidation reward, and holds no collat in the position.
      expect(await c.base.balanceOf(c.wallet.address)).to.be.gt(baseBefore)
      expect((await c.mm.getPositionAssets(0)).length).to.eq(1)
    })

    it('positionClose stops selling once the base asset covers the debt', async () => {
      const c = await threeAssetPosition(5000n)
      await time.increase(30 * DAY) // debt 1.5; holds 1 base, 1 collat, 1 third
      const collatBefore = await c.collat.balanceOf(c.wallet.address)
      await c.mm.positionClose(0, true)
      // Selling one non-base asset (≈0.997 base) was enough; the other came back untouched.
      expect(await c.collat.balanceOf(c.wallet.address)).to.be.gte(collatBefore)
      const thirdBack = (await c.third.balanceOf(c.wallet.address))
      // Exactly one of the two was sold. (Walk order is from the end, so `third` is sold first.)
      expect(thirdBack).to.be.lt(await c.collat.balanceOf(c.wallet.address))
    })

    it('liquidation sells every non-base asset of a three-asset position', async () => {
      const c = await threeAssetPosition(10000n)
      await time.increase(120 * DAY) // debt 5 vs ~3 of value: underwater
      expect(await c.mm.subjectToLiquidation(0)).to.eq(true)
      await c.mm.liquidate(0, c.wallet.address)
      await time.increase(60)
      await c.mm.liquidate(0, c.wallet.address)
      expect((await c.mm.positions(0)).open).to.eq(false)
      // Nothing left behind: the forward walk used to skip one asset after the first swap-and-pop.
      expect((await c.mm.getPositionAssets(0)).length).to.eq(1)
      expect((await c.mm.getPositionBalances(0))[0]).to.eq(0n)
    })
  })

  describe('forced swaps (liquidate / positionClose) are floored at the oracle quote', () => {
    // Order with a punitive rate so a healthy two-asset position becomes liquidatable through
    // interest alone, without touching the pool price.
    async function underwaterWithCollateral() {
      const c = await loadFixture(fx)
      await c.seedPool()
      await c.mm.createOrder({ ...c.orderParams, interestRate: 10000n, duration: BigInt(365 * DAY) })
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))
      await time.increase(90 * DAY)
      expect(await c.mm.subjectToLiquidation(0)).to.eq(true)
      return c
    }

    // Dump 30% of the pool's collateral reserve in one block: spot collapses, the TWAP has not moved.
    async function crashCollateralSpot(c: Awaited<ReturnType<typeof fx>>) {
      await c.collat.approve(c.router.target, ethers.MaxUint256)
      await c.router.exactInputSingle({
        tokenIn: c.collat.target, tokenOut: c.base.target, fee: FeeAmount.MEDIUM, recipient: c.wallet.address,
        deadline: BigInt((await time.latest()) + 3600), amountIn: expandTo18Decimals(300),
        amountOutMinimum: 0, sqrtPriceLimitX96: 0, prefer223Out: false,
      })
    }

    it('liquidation swaps the collateral in a quiet market and closes the position', async () => {
      const { mm, wallet } = await underwaterWithCollateral()
      await mm.liquidate(0, wallet.address)              // freeze
      await time.increase(60)
      await mm.liquidate(0, wallet.address)              // liquidate: swaps collat -> base at ~1:1
      expect((await mm.positions(0)).open).to.eq(false)
      expect((await mm.order_status(0)).positions).to.eq(0n)
    })

    it('liquidation refuses a swap that returns less than 95% of the TWAP quote', async () => {
      const c = await underwaterWithCollateral()
      await c.mm.liquidate(0, c.wallet.address)          // freeze
      await crashCollateralSpot(c)
      // Spot is now far below the 30-minute TWAP the floor is derived from.
      await expect(c.mm.liquidate(0, c.wallet.address)).to.be.revertedWith('Too little received')
      expect((await c.mm.positions(0)).open).to.eq(true)
    })

    it('after a crash the liquidator waits for the TWAP to catch up, then liquidates through the floor', async () => {
      const c = await underwaterWithCollateral()
      // `other` is a third party: the lender names it keeper so it may complete a loss liquidation.
      await c.mm.orderSetLenderProtection(0, 0, c.other.address)
      await c.mm.connect(c.other).liquidate(0, c.other.address)   // freeze, `other` is the liquidator
      await crashCollateralSpot(c)
      // The liquidator has no swap of their own to fall back on.
      await expect(
        c.mm.connect(c.other).marginSwap(0, 1, 1, 0, expandTo18Decimals(1), c.base.target, FeeAmount.MEDIUM, 0, 0)
      ).to.be.revertedWith('MM07')
      await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.be.revertedWith('Too little received')
      // Once the TWAP reflects the crash the floor is met. The freeze (1 hour) is still live.
      await time.increase(c.TWAP_WINDOW)
      await c.mm.connect(c.other).liquidate(0, c.other.address)
      expect((await c.mm.positions(0)).open).to.eq(false)
    })

    it('positionClose applies the same floor when it has to sell collateral', async () => {
      const c = await loadFixture(fx)
      await c.seedPool()
      // 50% per 30 days: after 30 days the debt (1.5) exceeds the base held (1), so closing must sell collateral.
      await c.mm.createOrder({ ...c.orderParams, interestRate: 5000n, duration: BigInt(365 * DAY) })
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))
      await time.increase(30 * DAY)
      expect(await c.mm.subjectToLiquidation(0)).to.eq(false)

      await crashCollateralSpot(c)
      await expect(c.mm.positionClose(0, true)).to.be.revertedWith('Too little received')

      // Once the TWAP reflects the crash the quote and the market agree again and the close goes through.
      await time.increase(c.TWAP_WINDOW)
      // Cheaper collateral may no longer cover the debt; if it does, the close must succeed.
      if (!(await c.mm.subjectToLiquidation(0))) {
        await c.mm.positionClose(0, true)
        expect((await c.mm.positions(0)).open).to.eq(false)
      } else {
        await expect(c.mm.positionClose(0, true)).to.be.revertedWith('MM30')
      }
    })
  })

  // Order and position with a base-asset pool, 100 base deposited, ERC-20 approvals in place.
  async function fundedOrder(overrides: Record<string, unknown> = {}) {
    const c = await loadFixture(fx)
    await c.seedPool()
    await c.mm.createOrder({ ...c.orderParams, ...overrides })
    await c.mm.setOrderStatus(0, true)
    await c.base.approve(c.mm.target, ethers.MaxUint256)
    await c.collat.approve(c.mm.target, ethers.MaxUint256)
    await c.mm.orderDepositToken(0, expandTo18Decimals(100))
    return c
  }

  describe('interest accrual', () => {
    it('debt grows linearly with time at interestRate per 30 days', async () => {
      const c = await fundedOrder({ interestRate: 10000n, duration: BigInt(365 * DAY) }) // 100% per 30 days
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))
      const [debt0] = await c.mm.getPositionStatus(0)
      expect(debt0).to.eq(expandTo18Decimals(1))

      await time.increase(15 * DAY)
      const [debt15] = await c.mm.getPositionStatus(0)
      expect(debt15).to.be.closeTo(expandTo18Decimals(15) / 10n, expandTo18Decimals(1) / 100000n)

      await time.increase(15 * DAY)
      const [debt30] = await c.mm.getPositionStatus(0)
      expect(debt30).to.be.closeTo(expandTo18Decimals(2), expandTo18Decimals(1) / 100000n)
    })

    it('positionClose pays principal plus accrued interest back into the order', async () => {
      const c = await fundedOrder({ interestRate: 10000n, duration: BigInt(365 * DAY) })
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))
      // Top the position up so it can repay without selling collateral.
      await c.mm.positionDeposit(0, c.base.target, 0, expandTo18Decimals(1))
      await time.increase(15 * DAY)
      await c.mm.positionClose(0, true)
      // 100 deposited - 1 lent + 1.5 repaid.
      expect((await c.mm.orders(0)).balance).to.be.closeTo(expandTo18Decimals(1005) / 10n, expandTo18Decimals(1) / 100000n)
    })

    it('a zero-interest loan repays exactly the principal', async () => {
      const c = await fundedOrder({ interestRate: 0n, duration: BigInt(365 * DAY) })
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))
      await time.increase(200 * DAY)
      const [debt] = await c.mm.getPositionStatus(0)
      expect(debt).to.eq(expandTo18Decimals(1))
      await c.mm.positionClose(0, true)
      expect((await c.mm.orders(0)).balance).to.eq(expandTo18Decimals(100))
    })
  })

  describe('modifyOrder', () => {
    const args = (c: Awaited<ReturnType<typeof fx>>, whitelist: string) => [
      0, whitelist, 777n, BigInt(7 * DAY), 5n, 3, 4, c.oracle.target, 1n, c.base.target, BigInt(c.now + 30 * DAY),
    ] as const

    it('only the owner can modify', async () => {
      const c = await fundedOrder()
      await expect(c.mm.connect(c.other).modifyOrder(...args(c, c.whitelistId))).to.be.reverted
    })

    it('rewrites every field on an order without positions', async () => {
      const c = await fundedOrder()
      await c.mm.modifyOrder(...args(c, c.whitelistId))
      const o = await c.mm.orders(0)
      expect(o.interestRate).to.eq(777n)
      expect(o.duration).to.eq(BigInt(7 * DAY))
      expect(o.minLoan).to.eq(5n)
      expect(o.currencyLimit).to.eq(3n)
      expect(o.leverage).to.eq(4n)
      const [rewardAmount, rewardAsset, deadline] = await c.mm.getOrderExpirationData(0)
      expect(rewardAmount).to.eq(1n)
      expect(rewardAsset).to.eq(c.base.target)
      expect(deadline).to.eq(BigInt(c.now + 30 * DAY))
      // Balance and base asset are untouched.
      expect(o.balance).to.eq(expandTo18Decimals(100))
      expect(o.baseAsset).to.eq(c.base.target)
    })

    it('is blocked while the order has an open position', async () => {
      const c = await fundedOrder()
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))
      await expect(c.mm.modifyOrder(...args(c, c.whitelistId))).to.be.revertedWith('MM04')
      await c.mm.positionDeposit(0, c.base.target, 0, expandTo18Decimals(1))
      await c.mm.positionClose(0, true)
      await c.mm.modifyOrder(...args(c, c.whitelistId))
      expect((await c.mm.orders(0)).interestRate).to.eq(777n)
    })

    it('takes the reward only in ETH or the base asset, on creating and on changing an order', async () => {
      const c = await fundedOrder()
      const change = (reward: any) => {
        const a: any[] = [...args(c, c.whitelistId)]
        a[9] = reward
        return c.mm.modifyOrder(...a)
      }
      for (const bad of [c.collat.target, c.other.address]) {
        await expect(c.mm.createOrder({ ...c.orderParams, liquidationRewardAsset: bad })).to.be.revertedWith('MM40')
        await expect(change(bad)).to.be.revertedWith('MM40')
      }
      for (const good of [c.base.target, ethers.ZeroAddress]) {
        await c.mm.createOrder({ ...c.orderParams, liquidationRewardAsset: good })
        await change(good)
        expect((await c.mm.orders(0)).expirationData.liquidationRewardAsset).to.eq(good)
      }
    })

    it('a contract that cannot receive ETH can close when the ETH reward is zero', async () => {
      const c = await fundedOrder({ liquidationRewardAsset: ethers.ZeroAddress, liquidationRewardAmount: 0n })
      const borrower: any = await (await ethers.getContractFactory('TestContractBorrower')).deploy()
      const one = expandTo18Decimals(1)
      await c.collat.transfer(borrower.target, one)
      await c.base.transfer(borrower.target, one)
      const exec = (to: any, fn: string, a: any[]) => borrower.exec(to.target, to.interface.encodeFunctionData(fn, a))
      for (const t of [c.base, c.collat]) await exec(t, 'approve', [c.mm.target, ethers.MaxUint256])
      await exec(c.mm, 'takeLoan', [0, one, 0, one, await c.mm.orderTerms(0)])
      await exec(c.mm, 'positionDeposit', [0, c.base.target, 0, one / 2n])
      await expect(exec(c.mm, 'positionClose', [0, false])).to.emit(c.mm, 'PositionClosed')
    })

    it('a loan is refused when any term changed after the borrower read them', async () => {
      const c = await fundedOrder()
      const loan = (terms: string) => c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), terms)
      let seen = await c.mm.orderTerms(0)
      expect(seen).to.not.eq(ethers.ZeroHash)
      const changes = [
        () => c.mm.modifyOrder(...args(c, c.whitelistId)),
        () => c.mm.orderSetCollaterals(0, [c.collat.target, c.base.target]),
        () => c.mm.orderSetLenderProtection(0, 2000, ethers.ZeroAddress),
        () => c.mm.multicall([c.mm.interface.encodeFunctionData('orderSetCollaterals', [0, [c.collat.target]])]),
      ]
      for (const change of changes) {
        await change()
        await expect(loan(seen)).to.be.revertedWith('MM39')
        const now = await c.mm.orderTerms(0)
        expect(now).to.not.eq(seen)
        seen = now
      }
      await expect(loan(ethers.ZeroHash)).to.be.revertedWith('MM39')
      // Changing terms and back is still a change: the fingerprint is never reused.
      await changes[1]()
      await changes[3]()
      await expect(loan(seen)).to.be.revertedWith('MM39')
      // What does not touch the terms leaves the fingerprint alone.
      const last = await c.mm.orderTerms(0)
      await c.mm.orderSetLenderProtection(0, 2000, c.other.address)
      await c.mm.setOrderStatus(0, false)
      await c.mm.setOrderStatus(0, true)
      expect(await c.mm.orderTerms(0)).to.eq(last)
      await expect(loan(last)).to.emit(c.mm, 'PositionOpened')
    })

    it('orderSetCollaterals is likewise blocked with open positions and rejects an empty list', async () => {
      const c = await fundedOrder()
      await expect(c.mm.orderSetCollaterals(0, [])).to.be.revertedWith('MM05')
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))
      await expect(c.mm.orderSetCollaterals(0, [c.third.target])).to.be.revertedWith('MM04')
    })
  })

  describe('currencyLimit', () => {
    it('caps the number of distinct assets a position may hold', async () => {
      const c = await loadFixture(fx)
      await c.seedPool()
      await c.seedThirdPool()
      const list = [c.base.target.toString(), c.collat.target.toString(), c.third.target.toString()]
      await c.mm.addTokenlist(list, false)
      // Limit 2: base + collateral fill it; a third asset must be refused.
      await c.mm.createOrder({ ...c.orderParams, whitelistId: await predictTokenListsID(list, false), currencyLimit: 2n })
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.third.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))

      await expect(c.mm.positionDeposit(0, c.third.target, 2, expandTo18Decimals(1))).to.be.reverted
      // Adding to an asset the position already holds does not count against the limit.
      await c.mm.positionDeposit(0, c.collat.target, 1, expandTo18Decimals(1))
      expect((await c.mm.getPositionAssets(0)).length).to.eq(2)
    })

    it('positionDeposit rejects assets outside the whitelist', async () => {
      const c = await fundedOrder()
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))
      await c.third.approve(c.mm.target, ethers.MaxUint256)
      await expect(c.mm.positionDeposit(0, c.third.target, 0, expandTo18Decimals(1))).to.be.reverted
      await expect(c.mm.positionDeposit(0, c.third.target, 1, expandTo18Decimals(1))).to.be.reverted
    })

    it('positionDeposit refuses a whitelisted asset the oracle cannot price, and still takes base top-ups', async () => {
      const c = await loadFixture(fx)
      await c.seedPool() // base/collat only: no pool prices third against the base asset
      const list = [c.base.target.toString(), c.collat.target.toString(), c.third.target.toString()]
      await c.mm.addTokenlist(list, false)
      await c.mm.createOrder({ ...c.orderParams, whitelistId: await predictTokenListsID(list, false) })
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.third.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))

      // An unpriceable holding would leave the position impossible to value, close or liquidate.
      await expect(c.mm.positionDeposit(0, c.third.target, 2, expandTo18Decimals(1))).to.be.revertedWith('Oracle: no pool found')
      expect((await c.mm.getPositionAssets(0)).length).to.eq(2)
      // The base asset needs no price, and priced assets are still accepted.
      await c.mm.positionDeposit(0, c.base.target, 0, expandTo18Decimals(1))
      await c.mm.positionDeposit(0, c.collat.target, 1, expandTo18Decimals(1))
      // Once a pool can price it, the same deposit goes through.
      await c.seedThirdPool()
      await c.mm.positionDeposit(0, c.third.target, 2, expandTo18Decimals(1))
      expect((await c.mm.getPositionAssets(0)).length).to.eq(3)
    })
  })

  describe('ERC-223 assets in a position', () => {
    // Whitelist: base, collat (ERC-20) and collat223. The position receives collat223 through
    // tokenReceived() and swaps it back to the base asset via the ERC-223 pool side.
    async function positionWith223Collateral() {
      const c = await loadFixture(fx)
      await c.seedPool()
      const list = [c.base.target.toString(), c.collat.target.toString(), c.collat223.target.toString()]
      await c.mm.addTokenlist(list, false)
      await c.mm.createOrder({ ...c.orderParams, whitelistId: await predictTokenListsID(list, false) })
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))

      const amount = expandTo18Decimals(1)
      await c.collat223['transfer(address,uint256)'](c.mm.target, amount)   // credits erc223deposit[wallet][collat223]
      expect(await c.mm.erc223deposit(c.wallet.address, c.collat223.target)).to.eq(amount)
      await c.mm.positionDeposit(0, c.collat223.target, 2, amount)
      expect(await c.mm.erc223deposit(c.wallet.address, c.collat223.target)).to.eq(0n)
      expect((await c.mm.getPositionAssets(0)).length).to.eq(3)
      return { ...c, amount }
    }

    it('an ERC-223 transfer followed by positionDeposit credits the position', async () => {
      const c = await positionWith223Collateral()
      const id = await c.mm.getAssetId(0, c.collat223.target)
      expect((await c.mm.getPositionBalances(0))[Number(id)]).to.eq(c.amount)
    })

    it('marginSwap223 sells the ERC-223 asset into the base asset', async () => {
      const c = await positionWith223Collateral()
      const id = await c.mm.getAssetId(0, c.collat223.target)
      const baseBefore = (await c.mm.getPositionBalances(0))[0]
      await c.mm.marginSwap223(0, id, 2, 0, c.amount, c.base.target, FeeAmount.MEDIUM, 0)
      const balances = await c.mm.getPositionBalances(0)
      expect(balances[0]).to.be.gt(baseBefore)
      expect(balances[0] - baseBefore, 'roughly 1:1 minus the 0.3% fee').to.be.closeTo(c.amount, c.amount / 100n)
      // Fully sold: the asset was removed from the position.
      expect((await c.mm.getPositionAssets(0)).length).to.eq(2)
    })

    it('marginSwap223 is owner-only', async () => {
      const c = await positionWith223Collateral()
      const id = await c.mm.getAssetId(0, c.collat223.target)
      await expect(c.mm.connect(c.other).marginSwap223(0, id, 2, 0, c.amount, c.base.target, FeeAmount.MEDIUM, 0))
        .to.be.revertedWith('MM07')
    })

    it("marginSwap223 enforces the owner's minimum output", async () => {
      const c = await positionWith223Collateral()
      const id = await c.mm.getAssetId(0, c.collat223.target)
      // About 0.997 base comes back for 1 collat223 (0.3% fee); asking for the full amount must fail.
      await expect(c.mm.marginSwap223(0, id, 2, 0, c.amount, c.base.target, FeeAmount.MEDIUM, c.amount))
        .to.be.revertedWith('MM21')
      const baseBefore = (await c.mm.getPositionBalances(0))[0]
      await c.mm.marginSwap223(0, id, 2, 0, c.amount, c.base.target, FeeAmount.MEDIUM, (c.amount * 99n) / 100n)
      expect((await c.mm.getPositionBalances(0))[0] - baseBefore).to.be.gte((c.amount * 99n) / 100n)
    })

    it('the ERC-223 asset is priced through the oracle like any other holding', async () => {
      const c = await positionWith223Collateral()
      // The position holds 1 base, 1 collat, 1 collat223 against a debt of ~1: every leg is priced.
      const [debt, value] = await c.mm.getPositionStatus(0)
      expect(value).to.be.closeTo(expandTo18Decimals(3), expandTo18Decimals(1) / 100n)
      expect(debt).to.be.closeTo(expandTo18Decimals(1), expandTo18Decimals(1) / 1000n)
    })
  })

  describe('Ether orders', () => {
    const ETH = ethers.ZeroAddress
    async function ethOrder() {
      const c = await loadFixture(fx)
      await c.mm.addTokenlist([ETH], false)
      await c.mm.createOrder({
        ...c.orderParams,
        whitelistId: await predictTokenListsID([ETH], false),
        asset: ETH, collateral: [ETH],
        liquidationRewardAsset: ETH, liquidationRewardAmount: expandTo18Decimals(1) / 100n,
        interestRate: 10000n, duration: BigInt(365 * DAY),
      })
      await c.mm.setOrderStatus(0, true)
      await c.mm.orderDepositEth(0, { value: expandTo18Decimals(10) })
      return c
    }

    it('orderDepositEth credits the order and orderWithdraw returns Ether', async () => {
      const c = await ethOrder()
      expect((await c.mm.orders(0)).balance).to.eq(expandTo18Decimals(10))
      const before = await ethers.provider.getBalance(c.wallet.address)
      const tx = await c.mm.orderWithdraw(0, expandTo18Decimals(4))
      const rc = await tx.wait()
      const gas = rc!.gasUsed * rc!.gasPrice
      expect(await ethers.provider.getBalance(c.wallet.address)).to.eq(before + expandTo18Decimals(4) - gas)
      expect((await c.mm.orders(0)).balance).to.eq(expandTo18Decimals(6))
    })

    it('orderDepositEth is refused on a token order and orderDepositToken on an Ether order', async () => {
      const c = await ethOrder()
      await expect(c.mm.orderDepositToken(0, 1n)).to.be.reverted
      const t = await fundedOrder()
      await expect(t.mm.orderDepositEth(0, { value: 1n })).to.be.reverted
    })

    it('takeLoan with Ether collateral and reward, then positionClose pays out in Ether', async () => {
      const c = await ethOrder()
      const collateral = expandTo18Decimals(1)
      const reward = expandTo18Decimals(1) / 100n
      await expect(c.mm.takeLoan(0, expandTo18Decimals(1), 0, collateral, await c.mm.orderTerms(0), { value: collateral }))
        .to.be.revertedWith('MM17')
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, collateral, await c.mm.orderTerms(0), { value: collateral + reward })
      // Ether is both base and collateral, so the position holds a single 2 ETH balance.
      expect((await c.mm.getPositionAssets(0)).length).to.eq(1)
      expect((await c.mm.getPositionBalances(0))[0]).to.eq(expandTo18Decimals(2))

      await time.increase(15 * DAY) // debt 1.5
      const before = await ethers.provider.getBalance(c.wallet.address)
      const tx = await c.mm.positionClose(0, true)
      const rc = await tx.wait()
      const gas = rc!.gasUsed * rc!.gasPrice
      // Owner gets 2 - 1.5 leftover plus the reward back.
      const expected = before - gas + expandTo18Decimals(5) / 10n + reward
      expect(await ethers.provider.getBalance(c.wallet.address)).to.be.closeTo(expected, expandTo18Decimals(1) / 100000n)
      expect((await c.mm.orders(0)).balance).to.be.closeTo(expandTo18Decimals(105) / 10n, expandTo18Decimals(1) / 100000n)
    })

    it('takeLoan rejects Ether beyond collateral plus reward instead of keeping it', async () => {
      const c = await ethOrder()
      const collateral = expandTo18Decimals(1)
      const reward = expandTo18Decimals(1) / 100n
      await expect(c.mm.takeLoan(0, expandTo18Decimals(1), 0, collateral, await c.mm.orderTerms(0), { value: collateral + reward + 1n }))
        .to.be.revertedWith('MM18')
      // A token order takes no Ether at all.
      const t = await fundedOrder()
      await expect(t.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await t.mm.orderTerms(0), { value: 1n }))
        .to.be.revertedWith('MM18')
    })
  })

  describe('WETH9 orders', () => {
    it('orderDepositWETH9 wraps the Ether and credits the order', async () => {
      const c = await loadFixture(fx)
      const weth = c.weth9.target.toString()
      await c.mm.addTokenlist([weth], false)
      await c.mm.createOrder({
        ...c.orderParams, whitelistId: await predictTokenListsID([weth], false),
        asset: weth, collateral: [weth], liquidationRewardAsset: weth,
      })
      await c.mm.setOrderStatus(0, true)
      await c.mm.orderDepositWETH9(0, weth, { value: expandTo18Decimals(3) })
      expect((await c.mm.orders(0)).balance).to.eq(expandTo18Decimals(3))
      expect(await c.weth9.balanceOf(c.mm.target)).to.eq(expandTo18Decimals(3))
    })

    it('orderDepositWETH9 rejects a WETH address that is not the order base asset', async () => {
      const c = await fundedOrder()
      await expect(c.mm.orderDepositWETH9(0, c.weth9.target, { value: 1n })).to.be.reverted
    })
  })

  describe('positionWithdraw', () => {
    it('is refused while the position is open and works after a close without autoWithdraw', async () => {
      const c = await fundedOrder({ interestRate: 0n })
      await c.mm.takeLoan(0, expandTo18Decimals(1), 0, expandTo18Decimals(1), await c.mm.orderTerms(0))
      await expect(c.mm.positionWithdraw(0, c.collat.target)).to.be.revertedWith('MM32')
      await c.mm.positionClose(0, false)
      const before = await c.collat.balanceOf(c.wallet.address)
      await c.mm.positionWithdraw(0, c.collat.target)
      expect(await c.collat.balanceOf(c.wallet.address)).to.eq(before + expandTo18Decimals(1))
      await expect(c.mm.positionWithdraw(0, c.collat.target)).to.be.revertedWith('MM25')
      await expect(c.mm.connect(c.other).positionWithdraw(0, c.base.target)).to.be.revertedWith('MM07')
    })
  })

  // Fund-safety regressions from the 2026-10 audit. Each test states the safe behaviour; before the
  // fixes they failed because the attack worked.
  describe('fund safety (2026-10 audit)', () => {
    const ETH = ethers.ZeroAddress
    const ONE = expandTo18Decimals(1)

    // A second, thin pool for base/collat at the LOW fee tier, opened at `basePerCollat` instead of 1:1.
    async function thinPool(c: Awaited<ReturnType<typeof fx>>, basePerCollat: [bigint, bigint], amount = ONE) {
      const TS = TICK_SPACINGS[FeeAmount.LOW]
      const baseIs0 = c.base.target.toString().toLowerCase() < c.collat.target.toString().toLowerCase()
      const [t0, t1] = baseIs0 ? [c.base, c.collat] : [c.collat, c.base]
      const [w0, w1] = baseIs0 ? [c.tokens[3], c.tokens[4]] : [c.tokens[4], c.tokens[3]]
      // price = token1 / token0
      const [num, den] = basePerCollat
      const sqrt = baseIs0 ? encodePriceSqrt(den, num) : encodePriceSqrt(num, den)
      await c.nft.createAndInitializePoolIfNecessary(t0.target.toString(), t1.target.toString(),
        w0.target.toString(), w1.target.toString(), FeeAmount.LOW, sqrt)
      await t0.approve(c.nft.target, ethers.MaxUint256)
      await t1.approve(c.nft.target, ethers.MaxUint256)
      await c.nft.mint({
        token0: t0.target.toString(), token1: t1.target.toString(),
        tickLower: getMinTick(TS), tickUpper: getMaxTick(TS),
        amount0Desired: amount, amount1Desired: amount, amount0Min: 0, amount1Min: 0,
        recipient: c.wallet.address, deadline: BigInt((await time.latest()) + 3600), fee: FeeAmount.LOW,
      })
      return await c.factory.getPool(t0.target.toString(), t1.target.toString(), FeeAmount.LOW)
    }

    async function twoEthOrders() {
      const c = await loadFixture(fx)
      await c.mm.addTokenlist([ETH], false)
      const p = {
        ...c.orderParams, whitelistId: await predictTokenListsID([ETH], false),
        asset: ETH, collateral: [ETH], liquidationRewardAsset: ETH, liquidationRewardAmount: ONE / 100n,
      }
      // Order 0 belongs to an honest lender with 10 ETH in it.
      await c.mm.connect(c.other).createOrder(p)
      await c.mm.connect(c.other).setOrderStatus(0, true)
      await c.mm.connect(c.other).orderDepositEth(0, { value: expandTo18Decimals(10) })
      return { ...c, p }
    }

    it('multicall cannot credit one Ether payment to an order twice', async () => {
      const c = await twoEthOrders()
      await c.mm.createOrder(c.p)                       // order 1: the caller's own
      await c.mm.setOrderStatus(1, true)
      const call = c.mm.interface.encodeFunctionData('orderDepositEth', [1])
      await expect(c.mm.multicall([call, call], { value: ONE })).to.be.reverted
      expect((await c.mm.orders(1)).balance).to.eq(0n)
      expect(await ethers.provider.getBalance(c.mm.target)).to.eq(expandTo18Decimals(10))
    })

    it('multicall cannot spend Ether held for other orders through orderDepositWETH9', async () => {
      const c = await twoEthOrders()
      const weth = c.weth9.target.toString()
      await c.mm.addTokenlist([weth], false)
      await c.mm.createOrder({ ...c.p, whitelistId: await predictTokenListsID([weth], false),
        asset: weth, collateral: [weth], liquidationRewardAsset: weth })
      await c.mm.setOrderStatus(1, true)
      const call = c.mm.interface.encodeFunctionData('orderDepositWETH9', [1, weth])
      await expect(c.mm.multicall([call, call, call], { value: ONE })).to.be.reverted
      expect(await ethers.provider.getBalance(c.mm.target)).to.eq(expandTo18Decimals(10))
    })

    it('multicall cannot reuse one Ether payment as collateral for two loans', async () => {
      const c = await twoEthOrders()
      const call = c.mm.interface.encodeFunctionData('takeLoan', [0, ONE, 0, ONE, await c.mm.orderTerms(0)])
      await expect(c.mm.multicall([call, call], { value: ONE + ONE / 100n })).to.be.reverted
      expect(await c.mm.positionIndex()).to.eq(0n)
    })

    it('the borrower cannot swap the loan into a thin pool and leave the position underwater', async () => {
      const c = await fundedOrder()
      await c.mm.takeLoan(0, expandTo18Decimals(4), 0, ONE, await c.mm.orderTerms(0))    // 4 base borrowed on 1 collat, 5x
      // A pool the borrower controls, where 1 base buys only 0.01 collat.
      await thinPool(c, [100n, 1n])
      // Selling the 4 base there would leave holdings worth ~1 against a debt of 4.
      await expect(
        c.mm.marginSwap(0, 0, 0, 1, expandTo18Decimals(4), c.collat.target, FeeAmount.LOW, 0, 0)
      ).to.be.reverted
      expect(await c.mm.subjectToLiquidation(0)).to.eq(false)
      // An ordinary swap at the fair pool is still allowed.
      await c.mm.marginSwap(0, 0, 0, 1, ONE, c.collat.target, FeeAmount.MEDIUM, 0, 0)
    })

    it('a liquidator cannot sell a frozen position\'s assets through marginSwap', async () => {
      const c = await loadFixture(fx)
      await c.seedPool()
      await c.mm.createOrder({ ...c.orderParams, interestRate: 10000n, duration: BigInt(365 * DAY) })
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      await c.mm.takeLoan(0, ONE, 0, ONE, await c.mm.orderTerms(0))
      await time.increase(90 * DAY)
      // `other` is a third party: the lender names it keeper so it may complete a loss liquidation.
      await c.mm.orderSetLenderProtection(0, 0, c.other.address)
      await c.mm.connect(c.other).liquidate(0, c.other.address)   // `other` freezes and is the liquidator
      // A pool where 1 collat fetches only 0.01 base.
      await thinPool(c, [1n, 100n])
      await expect(
        c.mm.connect(c.other).marginSwap(0, 1, 1, 0, ONE, c.base.target, FeeAmount.LOW, 0, 0)
      ).to.be.reverted
      // Liquidation itself sells at the floored oracle quote and completes.
      await time.increase(60)
      await c.mm.connect(c.other).liquidate(0, c.other.address)
      expect((await c.mm.positions(0)).open).to.eq(false)
    })

    it('the oracle prices an asset the same whether it is named by its ERC-20 or its ERC-223 address', async () => {
      const c = await loadFixture(fx)
      // Only pool: 4 base per collat, with TWAP history.
      const pool = await thinPool(c, [4n, 1n], expandTo18Decimals(100))
      await (await ethers.getContractAt('contracts/interfaces/IUniswapV3Pool.sol:IUniswapV3Pool', pool)).increaseObservationCardinalityNext(16)
      await time.increase(c.TWAP_WINDOW)
      const base223 = c.tokens[3].target, collat223 = c.tokens[4].target
      for (const b of [c.base.target, base223]) {
        for (const k of [c.collat.target, collat223]) {
          expect(await c.oracle.getAmountOut(b, k, ONE), `base ${b} for collat ${k}`).to.be.closeTo(ONE * 4n, ONE / 25n)
          expect(await c.oracle.getAmountOut(k, b, ONE), `collat ${k} for base ${b}`).to.be.closeTo(ONE / 4n, ONE / 100n)
        }
      }
    })

    it('the oracle does not switch to a skewed pool when liquidity is added in the same block', async () => {
      const c = await loadFixture(fx)
      await c.seedPool()                                   // MEDIUM pool, 1:1, deep, with TWAP history
      const pool = await thinPool(c, [4n, 1n], ONE / 1000n) // LOW pool at 4 base per collat, nearly empty
      await (await ethers.getContractAt('contracts/interfaces/IUniswapV3Pool.sol:IUniswapV3Pool', pool)).increaseObservationCardinalityNext(16)
      await time.increase(c.TWAP_WINDOW)
      const before = await c.oracle.getAmountOut(c.base.target, c.collat.target, ONE)
      // Pile liquidity into the skewed pool just before the valuation.
      const TS = TICK_SPACINGS[FeeAmount.LOW]
      const baseIs0 = c.base.target.toString().toLowerCase() < c.collat.target.toString().toLowerCase()
      const [t0, t1] = baseIs0 ? [c.base, c.collat] : [c.collat, c.base]
      await c.nft.mint({
        token0: t0.target.toString(), token1: t1.target.toString(),
        tickLower: getMinTick(TS), tickUpper: getMaxTick(TS),
        amount0Desired: expandTo18Decimals(100000), amount1Desired: expandTo18Decimals(100000),
        amount0Min: 0, amount1Min: 0, recipient: c.wallet.address,
        deadline: BigInt((await time.latest()) + 3600), fee: FeeAmount.LOW,
      })
      const after = await c.oracle.getAmountOut(c.base.target, c.collat.target, ONE)
      expect(after).to.be.closeTo(before, before / 20n)
    })

    // The order's oracle alone decides solvency and the forced-sale floor, so a lender who could
    // name their own could report a crash, liquidate a healthy borrower and sell at any price.
    it('an order can only name the module\'s price oracle', async () => {
      const c = await loadFixture(fx)
      expect(await c.mm.priceOracle()).to.eq(c.oracle.target)
      const rogue = await (await ethers.getContractFactory('MarginTestOracle')).deploy(c.factory.target, c.TWAP_WINDOW)
      await expect(c.mm.createOrder({ ...c.orderParams, oracle: rogue.target })).to.be.revertedWith('MM03')
      await expect(c.mm.createOrder({ ...c.orderParams, oracle: ethers.ZeroAddress })).to.be.revertedWith('MM03')
      await c.mm.createOrder(c.orderParams)
      expect((await c.mm.orders(0)).oracle).to.eq(c.oracle.target)
    })

    it('modifyOrder cannot switch an order to another oracle', async () => {
      const c = await loadFixture(fx)
      await c.mm.createOrder(c.orderParams)
      const rogue = await (await ethers.getContractFactory('MarginTestOracle')).deploy(c.factory.target, c.TWAP_WINDOW)
      const modify = (oracle: string) => c.mm.modifyOrder(
        0, c.whitelistId, 777n, BigInt(7 * DAY), 5n, 3, 4, oracle, 1n, c.base.target, BigInt(c.now + 30 * DAY))
      await expect(modify(rogue.target.toString())).to.be.revertedWith('MM03')
      await modify(c.oracle.target.toString())
      expect((await c.mm.orders(0)).oracle).to.eq(c.oracle.target)
    })

    it('the module cannot be deployed without an oracle contract', async () => {
      const { factory, router } = await loadFixture(completeFixture)
      const MM = await ethers.getContractFactory('MarginModule')
      await expect(MM.deploy(factory.target, router.target, ethers.ZeroAddress)).to.be.revertedWith('MM02')
    })
  })

  describe('liquidation safety: maintenance margin, freeze recovery, stepwise sale, shortfall', () => {
    const ONE = expandTo18Decimals(1)

    // A position on the seeded 1:1 base/collateral pool: `loan` base against `collateral` collat,
    // on an order charging `interestRate` per 30 days (10000 = 100%, so the debt grows by one loan
    // every 30 days).
    async function pooledPosition(interestRate: bigint, loan = ONE, collateral = ONE, leverage = 5n) {
      const c = await loadFixture(fx)
      await c.seedPool()
      await c.mm.createOrder({ ...c.orderParams, interestRate, leverage, duration: BigInt(365 * DAY) })
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      await c.mm.takeLoan(0, loan, 0, collateral, await c.mm.orderTerms(0))
      return c
    }

    // Bounty #49: the forced sale looked the sold asset and the base asset up in the order's static
    // trading list and reverted when either was missing, although the module accepts the base asset
    // and the position's initial collateral without a list entry. A lender who listed only the tokens
    // to trade (the app does not add the loan token) got positions nobody could liquidate or close.
    async function unlistedPosition() {
      const c = await loadFixture(fx)
      await c.seedPool()
      const list = [c.third.target.toString()]   // neither the base asset nor the collateral
      await c.mm.addTokenlist(list, false)
      await c.mm.createOrder({ ...c.orderParams, whitelistId: predictTokenListsID(list, false), interestRate: 10000n, duration: BigInt(365 * DAY) })
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      await c.mm.takeLoan(0, ONE, 0, ONE, await c.mm.orderTerms(0))
      return c
    }

    it('liquidates a position whose order lists neither its base asset nor its collateral (bounty #49)', async () => {
      const c = await unlistedPosition()
      await time.increase(26 * DAY)                                 // inside the buffer: debt ~1.87, value ~2
      await c.mm.connect(c.other).liquidate(0, c.other.address)   // freeze
      await time.increase(60)
      await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.emit(c.mm, 'Liquidation')
      expect((await c.mm.positions(0)).open).to.eq(false)
    })

    it('steps a liquidation of such a position (bounty #49)', async () => {
      const c = await unlistedPosition()
      await time.increase(26 * DAY)
      await c.mm.connect(c.other).liquidate(0, c.other.address)
      await time.increase(60)
      await c.mm.connect(c.other).liquidateStep(0, c.collat.target, ONE / 2n)
      expect((await c.mm.getPositionBalances(0))[1]).to.eq(ONE / 2n)
    })

    it('its owner can close it when the collateral has to be sold to repay (bounty #49)', async () => {
      const c = await unlistedPosition()
      await time.increase(DAY)                                      // debt ~1.03 > the 1 base held
      await c.mm.positionClose(0, true)
      expect((await c.mm.positions(0)).open).to.eq(false)
    })

    it('liquidates while the holdings still cover the debt, once they are inside the 10% buffer', async () => {
      const c = await pooledPosition(10000n)
      expect(await c.mm.MAINTENANCE_MARGIN_BPS()).to.eq(1000n)
      // Holds 1 base + 1 collat (~1 base at the TWAP) against a debt of 1 growing 1 per 30 days.
      // Day 15: debt 1.5, threshold 1.65, value ~2: solvent.
      await time.increase(15 * DAY)
      expect(await c.mm.subjectToLiquidation(0)).to.eq(false)
      // Day 26: debt 1.87, threshold 2.05, value ~2: liquidatable, although the holdings still
      // cover the debt. Before the buffer this position was left alone until the holdings no longer
      // covered the debt at all, and every cost of the forced sale came out of the lender.
      await time.increase(11 * DAY)
      const [debt, value] = await c.mm.getPositionStatus(0)
      expect(value, 'holdings still cover the debt').to.be.gt(debt)
      expect(await c.mm.subjectToLiquidation(0)).to.eq(true)
    })

    it('takeLoan rejects a loan that would open inside the buffer', async () => {
      const c = await loadFixture(fx)
      await c.seedPool()
      await c.mm.createOrder({ ...c.orderParams, leverage: 200n })
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      // 1 base against 0.05 collat passes the 200x cap but is worth ~1.05 against a threshold of 1.1.
      await expect(c.mm.takeLoan(0, ONE, 0, ONE / 20n, await c.mm.orderTerms(0))).to.be.revertedWith('MM19')
      // 0.2 collat: worth ~1.2, outside the buffer.
      await c.mm.takeLoan(0, ONE, 0, ONE / 5n, await c.mm.orderTerms(0))
      expect(await c.mm.subjectToLiquidation(0)).to.eq(false)
    })

    it('InitialLeverage reports the opening ratio with two decimals', async () => {
      const c = await loadFixture(fx)
      await c.seedPool()
      await c.mm.createOrder(c.orderParams)
      await c.mm.setOrderStatus(0, true)
      await c.base.approve(c.mm.target, ethers.MaxUint256)
      await c.collat.approve(c.mm.target, ethers.MaxUint256)
      await c.mm.orderDepositToken(0, expandTo18Decimals(100))
      // (2 collat ≈ 2 base + 3 base loan) / 2 = 2.5x. The old integer division reported 2.
      await expect(c.mm.takeLoan(0, ONE * 3n, 0, ONE * 2n, await c.mm.orderTerms(0)))
        .to.emit(c.mm, 'InitialLeverage')
        .withArgs(0, (v: bigint) => v >= 249n && v <= 251n)
    })

    it('a frozen position that recovers can be unfrozen, and frozen afresh if it dips again', async () => {
      const c = await pooledPosition(10000n)
      await time.increase(30 * DAY)                                 // debt 2, threshold 2.2, value ~2
      await c.mm.connect(c.other).liquidate(0, c.other.address)   // freeze
      await expect(c.mm.unfreeze(0)).to.be.revertedWith('MM27')

      // The owner tops the position up with 1 base: value ~3 against a threshold of 2.2.
      await c.mm.positionDeposit(0, c.base.target, 0, ONE)
      expect(await c.mm.subjectToLiquidation(0)).to.eq(false)
      await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.be.revertedWith('MM23')
      await expect(c.mm.connect(c.other).liquidateStep(0, c.collat.target, ONE / 10n)).to.be.revertedWith('MM23')

      // Anyone can lift the freeze now.
      await expect(c.mm.connect(c.other).unfreeze(0)).to.emit(c.mm, 'PositionUnfrozen').withArgs(0, c.other.address)
      const pos = await c.mm.positions(0)
      expect(pos.open).to.eq(true)
      expect(pos.frozenTime).to.eq(0n)
      expect(pos.liquidator).to.eq(ethers.ZeroAddress)
      await expect(c.mm.unfreeze(0)).to.be.revertedWith('MM26')

      // Interest keeps growing by 1 base per 30 days: after another 30 days the debt is 3 and the
      // threshold 3.3 against ~3 of holdings, so liquidate() places a fresh freeze.
      await time.increase(30 * DAY)
      await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.emit(c.mm, 'PositionFrozen')
      expect((await c.mm.positions(0)).frozenTime).to.be.gt(0n)
    })

    it('a frozen position that recovered can be closed by its owner without unfreezing', async () => {
      const c = await pooledPosition(10000n)
      await time.increase(30 * DAY)
      await c.mm.connect(c.other).liquidate(0, c.other.address)   // freeze
      await expect(c.mm.positionClose(0, true)).to.be.revertedWith('MM30')

      await c.mm.positionDeposit(0, c.base.target, 0, ONE * 2n)
      const before = (await c.mm.orders(0)).balance
      await c.mm.positionClose(0, true)
      expect((await c.mm.positions(0)).open).to.eq(false)
      // The lender got principal plus 30 days of interest back in full: this used to be locked
      // forever behind "Position frozen".
      expect((await c.mm.orders(0)).balance).to.be.closeTo(before + ONE * 2n, ONE / 100n)
      expect((await c.mm.order_status(0)).positions).to.eq(0n)
    })

    it('records the part of the debt a full liquidation could not recover', async () => {
      const c = await pooledPosition(10000n)
      // `other` is a third party: the lender names it keeper so it may complete a loss liquidation.
      await c.mm.orderSetLenderProtection(0, 0, c.other.address)
      await time.increase(60 * DAY)                                 // debt 3 against 1 base + 1 collat
      await c.mm.connect(c.other).liquidate(0, c.other.address)   // freeze
      await time.increase(60)
      const before = (await c.mm.orders(0)).balance
      await expect(c.mm.connect(c.other).liquidate(0, c.other.address))
        .to.emit(c.mm, 'LiquidationShortfall')
        .withArgs(0, 0, (v: bigint) => v > ONE * 95n / 100n && v < ONE * 105n / 100n)
      expect((await c.mm.positions(0)).open).to.eq(false)
      // The collateral fetched ~1 base; with the 1 base held that repays ~2 of the 3 owed.
      const recovered = (await c.mm.orders(0)).balance - before
      expect(recovered).to.be.closeTo(ONE * 2n, ONE / 50n)
      expect(await c.mm.orderShortfall(0)).to.be.closeTo(ONE, ONE / 50n)
      expect(recovered + await c.mm.orderShortfall(0)).to.be.closeTo(ONE * 3n, ONE / 1000n)
    })

    it('a position too large for its pool is sold in steps and then liquidated', async () => {
      // 100 base against 200 collat on a pool holding ~1000 of each.
      const c = await pooledPosition(10000n, expandTo18Decimals(100), expandTo18Decimals(200))
      // `other` is a third party: the lender names it keeper so it may complete a loss liquidation.
      await c.mm.orderSetLenderProtection(0, 0, c.other.address)
      await expect(c.mm.liquidateStep(0, c.collat.target, ONE)).to.be.revertedWith('MM26')
      await time.increase(60 * DAY)                                 // debt 300, threshold 330, value ~300
      expect(await c.mm.subjectToLiquidation(0)).to.eq(true)
      await c.mm.connect(c.other).liquidate(0, c.other.address)   // freeze
      await time.increase(60)

      // Selling all 200 collat at once moves the pool by ~17%, far below the 95% floor, so the
      // all-at-once liquidation can never go through.
      await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.be.revertedWith('Too little received')

      // Only the liquidator who placed the freeze may step, and only on an asset the position holds.
      await expect(c.mm.liquidateStep(0, c.collat.target, ONE)).to.be.revertedWith('MM26')
      await expect(c.mm.connect(c.other).liquidateStep(0, c.base.target, ONE)).to.be.revertedWith('MM25')
      await expect(c.mm.connect(c.other).liquidateStep(0, c.third.target, ONE)).to.be.revertedWith('MM25')
      await expect(c.mm.connect(c.other).liquidateStep(0, c.collat.target, expandTo18Decimals(201))).to.be.reverted

      // 20 collat per step moves the pool by ~2%; a TWAP window between steps lets the floor follow.
      // Two windows exhaust the one-hour freeze: a step on a lapsed freeze is refused, liquidate()
      // renews the freeze, and after a block the steps continue.
      for (let i = 0; i < 10; i++) {
        if (i > 0 && i % 2 === 0) {
          await expect(c.mm.connect(c.other).liquidateStep(0, c.collat.target, expandTo18Decimals(20))).to.be.revertedWith('MM26')
          await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.emit(c.mm, 'PositionFrozen')
          await time.increase(60)
        }
        await c.mm.connect(c.other).liquidateStep(0, c.collat.target, expandTo18Decimals(20))
        await time.increase(c.TWAP_WINDOW)
      }
      expect((await c.mm.getPositionAssets(0)).length, 'collateral fully sold and removed').to.eq(1)
      expect((await c.mm.positions(0)).open).to.eq(true)

      // The last freeze lapsed too: liquidate() renews it, then completes with nothing left to sell.
      await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.emit(c.mm, 'PositionFrozen')
      await time.increase(60)
      const before = (await c.mm.orders(0)).balance
      await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.emit(c.mm, 'LiquidationShortfall')
      expect((await c.mm.positions(0)).open).to.eq(false)
      expect((await c.mm.order_status(0)).positions).to.eq(0n)
      const [debt] = await c.mm.getPositionStatus(0)
      const recovered = (await c.mm.orders(0)).balance - before
      expect(recovered, 'the 100 base held plus the proceeds of the 200 collat').to.be.gt(expandTo18Decimals(250))
      expect(recovered + await c.mm.orderShortfall(0)).to.be.closeTo(debt, ONE / 100n)
    })

    it('under water, the lender or keeper may step a liquidation even when a third party placed the freeze', async () => {
      const c = await pooledPosition(10000n, expandTo18Decimals(100), expandTo18Decimals(200))
      await time.increase(60 * DAY)                                 // debt 300, value < 300 (under water)
      await c.mm.connect(c.other).liquidate(0, c.other.address)     // third party places freeze
      expect(await c.mm.positionUnderwaterSince(0)).to.be.greaterThan(0n)
      await time.increase(60)

      await expect(c.mm.connect(c.other).liquidateStep(0, c.collat.target, expandTo18Decimals(20))).to.be.revertedWith('MM38')
      // The lender takes over the live freeze to step the sale during LENDER_WINDOW.
      await c.mm.liquidateStep(0, c.collat.target, expandTo18Decimals(20))
      expect((await c.mm.positions(0)).liquidator).to.eq(c.wallet.address)
    })

    it('a third party that began stepping in the buffer hands over to the lender once the position is under water', async () => {
      const c = await pooledPosition(10000n, expandTo18Decimals(100), expandTo18Decimals(200))
      await time.increase(55 * DAY)                                 // debt ~283.33, value ~300, threshold ~311.67
      const [debt0, val0] = await c.mm.getPositionStatus(0)
      expect(val0).to.be.gt(debt0)
      expect(await c.mm.subjectToLiquidation(0)).to.eq(true)

      await c.mm.connect(c.other).liquidate(0, c.other.address)     // freeze inside the buffer
      expect(await c.mm.positionUnderwaterSince(0)).to.eq(0n)
      await time.increase(60)

      // Inside the buffer the freezer steps alone; the lender may not.
      await expect(c.mm.liquidateStep(0, c.collat.target, expandTo18Decimals(20))).to.be.revertedWith('MM26')
      // Step until the sale's costs push the value below the debt.
      let steps = 0
      for (;;) {
        const [d, v] = await c.mm.getPositionStatus(0)
        if (v < d) break
        expect(++steps).to.be.lte(10)
        if (steps > 1 && (steps - 1) % 2 === 0) {
          await c.mm.connect(c.other).liquidate(0, c.other.address) // renew the lapsed freeze
          await time.increase(60)
        }
        await c.mm.connect(c.other).liquidateStep(0, c.collat.target, expandTo18Decimals(20))
        await time.increase(c.TWAP_WINDOW)
      }

      // Under water: the loss belongs to the lender. The third party can neither step nor finish on
      // its own freeze any more; the lender takes the live freeze over and steps on.
      if ((await c.mm.positions(0)).frozenTime + 3600n < BigInt(await time.latest()) + 60n) {
        await c.mm.connect(c.other).liquidate(0, c.other.address)   // renew a lapsed freeze
        await time.increase(60)
      }
      expect((await c.mm.positions(0)).liquidator).to.eq(c.other.address)
      await expect(c.mm.connect(c.other).liquidateStep(0, c.collat.target, expandTo18Decimals(20))).to.be.revertedWith('MM38')
      await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.be.revertedWith('MM38')
      await c.mm.liquidateStep(0, c.collat.target, expandTo18Decimals(20))
      expect((await c.mm.positions(0)).liquidator).to.eq(c.wallet.address)
      expect(await c.mm.positionUnderwaterSince(0)).to.be.greaterThan(0n)
      // The lender now holds the freeze: the third party cannot take it back.
      await expect(c.mm.connect(c.other).liquidateStep(0, c.collat.target, expandTo18Decimals(1))).to.be.revertedWith('MM38')
    })

    // Bounty #94: a position valued just above its debt is inside the buffer, so LENDER_WINDOW did
    // not apply, yet the forced sale (up to 5% under the TWAP, plus the pool fee) can leave the
    // lender short. Any third party could realize that loss.
    async function justAboveDebt() {
      // 10 base against 10 collat on the ~1000/1000 pool: selling the 10 collat loses about 1.3% to
      // price impact and the 0.3% fee, well inside the 95% floor.
      const loan = expandTo18Decimals(10)
      const c = await pooledPosition(10000n, loan, loan)
      const [, value] = await c.mm.getPositionStatus(0)
      // Let interest carry the debt (loan + loan * t / 30 days) to 0.25% under the holdings' value.
      const opened = (await c.mm.positions(0)).createdAt
      await time.increaseTo(opened + (value * 9975n / 10000n - loan) * BigInt(30 * DAY) / loan)
      const [debt, val] = await c.mm.getPositionStatus(0)
      expect(val, 'valued above the debt').to.be.gt(debt)
      expect(await c.mm.subjectToLiquidation(0)).to.eq(true)
      await c.mm.connect(c.other).liquidate(0, c.other.address)   // freeze inside the buffer
      expect(await c.mm.positionUnderwaterSince(0)).to.eq(0n)
      await time.increase(60)
      return c
    }

    it('a third party cannot finish a buffer liquidation whose sale leaves the lender short (bounty #94)', async () => {
      const c = await justAboveDebt()
      await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.be.revertedWith('MM38')
      expect((await c.mm.positions(0)).open).to.eq(true)
      expect(await c.mm.positionUnderwaterSince(0), 'a refused attempt records nothing').to.eq(0n)
      // The lender may realize its own loss: it completes the live freeze and books the shortfall.
      await expect(c.mm.liquidate(0, c.wallet.address)).to.emit(c.mm, 'LiquidationShortfall')
      expect((await c.mm.positions(0)).open).to.eq(false)
      expect(await c.mm.orderShortfall(0)).to.be.gt(0n)
    })

    it('a third-party step may not sell the position under its debt either (bounty #94)', async () => {
      const c = await justAboveDebt()
      // Selling all 10 collat at once costs more than the 0.25% the value has over the debt.
      await expect(c.mm.connect(c.other).liquidateStep(0, c.collat.target, expandTo18Decimals(10))).to.be.revertedWith('MM38')
      // A step small enough to keep the value above the debt is still the freezer's to take.
      await c.mm.connect(c.other).liquidateStep(0, c.collat.target, ONE)
      const [debt, value] = await c.mm.getPositionStatus(0)
      expect(value).to.be.gte(debt)
      expect(await c.mm.positionUnderwaterSince(0)).to.eq(0n)
    })

    it("the lender's keeper may finish it (bounty #94)", async () => {
      const c = await justAboveDebt()
      const [, , keeper] = await ethers.getSigners()
      await c.mm.orderSetLenderProtection(0, 0, keeper.address)
      // An address that is neither lender nor keeper is still refused.
      await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.be.revertedWith('MM38')
      await expect(c.mm.connect(keeper).liquidate(0, keeper.address)).to.emit(c.mm, 'LiquidationShortfall')
    })

    it('once the position has been under water for LENDER_WINDOW, anyone may finish it (bounty #94)', async () => {
      const c = await justAboveDebt()
      await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.be.revertedWith('MM38')
      // A day of interest takes the position under water; a day after that the window is over.
      await time.increase(DAY)
      await c.mm.connect(c.other).liquidate(0, c.other.address)   // renews the lapsed freeze
      const since = await c.mm.positionUnderwaterSince(0)
      expect(since).to.be.gt(0n)
      await time.increase(DAY + 60)
      await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.emit(c.mm, 'PositionFrozen')
      await time.increase(60)
      await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.emit(c.mm, 'LiquidationShortfall')
    })

    it('a sale that still covers the debt stays open to anyone inside the buffer (bounty #94)', async () => {
      // 1 base + 1 collat with the debt 2% under their value: selling 1 collat costs about 0.4% of
      // it, so the sale covers the debt and the buffer rule is unchanged.
      const c = await pooledPosition(10000n)
      const [, value] = await c.mm.getPositionStatus(0)
      const opened = (await c.mm.positions(0)).createdAt
      await time.increaseTo(opened + (value * 98n / 100n - ONE) * BigInt(30 * DAY) / ONE)
      expect(await c.mm.subjectToLiquidation(0)).to.eq(true)
      await c.mm.connect(c.other).liquidate(0, c.other.address)   // freeze
      await time.increase(60)
      await expect(c.mm.connect(c.other).liquidate(0, c.other.address))
        .to.emit(c.mm, 'Liquidation').and.not.to.emit(c.mm, 'LiquidationShortfall')
    })
  })
  describe('lender protection', () => {
    // Same malicious-token setup as liquidatable(): base, collateral and reward are one token, so
    // the position holds 2 units (1 loan + 1 collateral) and the debt is 1 + t/30d at 100%/30d.
    async function evilOrders(marginBps: bigint[]) {
      const { mm, oracle, wallet, other, now, orderParams } = await loadFixture(fx)
      const evil = await (await ethers.getContractFactory('ReentrantCollateralToken')).deploy()
      const evilAddr = await evil.getAddress()
      await mm.addTokenlist([evilAddr], false)
      await evil.mint(wallet.address, expandTo18Decimals(1000))
      await evil.approve(mm.target, ethers.MaxUint256)
      for (let i = 0; i < marginBps.length; i++) {
        await mm.createOrder({
          whitelistId: await predictTokenListsID([evilAddr], false),
          interestRate: 10000n, duration: BigInt(3650 * DAY), minLoan: 1n,
          liquidationRewardAmount: 0n, liquidationRewardAsset: evilAddr, asset: evilAddr,
          deadline: BigInt(now + 3650 * DAY), currencyLimit: 5n, leverage: 200n,
          oracle: await oracle.getAddress(), collateral: [evilAddr],
        })
        if (marginBps[i] !== 0n) await mm.orderSetLenderProtection(i, marginBps[i], ethers.ZeroAddress)
        await mm.setOrderStatus(i, true)
        await mm.orderDepositToken(i, expandTo18Decimals(100))
        await mm.takeLoan(i, expandTo18Decimals(1), 0, expandTo18Decimals(1), await mm.orderTerms(i))
      }
      return { mm, evil, wallet, other, orderParams }
    }

    it('only the order owner sets protection; the margin is 0 or 10-50% and fixed while positions are open', async () => {
      const { mm, other, orderParams } = await evilOrders([0n])
      await expect(mm.connect(other).orderSetLenderProtection(0, 0, other.address)).to.be.reverted
      // Position 0 is open on order 0: the margin cannot change, the keeper can.
      await expect(mm.orderSetLenderProtection(0, 3000, ethers.ZeroAddress)).to.be.revertedWith('MM36')
      await mm.orderSetLenderProtection(0, 0, other.address)
      expect(await mm.orderLiquidationKeeper(0)).to.eq(other.address)
      // A fresh order: 999 and 5001 bps are out of range, 1000, 5000 and 0 are fine.
      await mm.createOrder(orderParams)
      await expect(mm.orderSetLenderProtection(1, 999, ethers.ZeroAddress)).to.be.revertedWith('MM37')
      await expect(mm.orderSetLenderProtection(1, 5001, ethers.ZeroAddress)).to.be.revertedWith('MM37')
      await mm.orderSetLenderProtection(1, 1000, ethers.ZeroAddress)
      await mm.orderSetLenderProtection(1, 5000, ethers.ZeroAddress)
      expect(await mm.orderMaintenanceMarginBps(1)).to.eq(5000n)
      await mm.orderSetLenderProtection(1, 0, ethers.ZeroAddress)
      expect(await mm.orderMaintenanceMarginBps(1)).to.eq(0n)
    })

    it('a larger maintenance margin makes a position liquidatable earlier', async () => {
      // Value 2 against debt 1 + t/30d. Default 10%: liquidatable once debt > 1.818 (t > 24.5 d).
      // 30%: once debt > 1.538 (t > 16.2 d). At 20 days only the 30% order's position is.
      const { mm } = await evilOrders([0n, 3000n])
      await time.increase(20 * DAY)
      expect(await mm.subjectToLiquidation(0), 'default margin').to.eq(false)
      expect(await mm.subjectToLiquidation(1), '30% margin').to.eq(true)
      await time.increase(6 * DAY)
      expect(await mm.subjectToLiquidation(0)).to.eq(true)
    })

    it('inside the buffer anyone may liquidate; the lender is not losing money', async () => {
      // 27 days: debt 1.9, value 2 (liquidatable at 10%, not under water).
      const { mm, other } = await evilOrders([0n])
      await time.increase(27 * DAY)
      await mm.connect(other).liquidate(0, other.address)
      expect(await mm.positionUnderwaterSince(0)).to.eq(0n)
      await time.increase(60)
      await mm.connect(other).liquidate(0, other.address)
      expect((await mm.positions(0)).open).to.eq(false)
    })

    it('under water, only the lender may complete the liquidation during the window', async () => {
      // 90 days: debt 4, value 2.
      const { mm, wallet, other } = await evilOrders([0n])
      await time.increase(90 * DAY)
      await mm.connect(other).liquidate(0, other.address)             // anyone may freeze
      expect(await mm.positionUnderwaterSince(0)).to.be.greaterThan(0n)
      await time.increase(60)
      await expect(mm.connect(other).liquidate(0, other.address)).to.be.revertedWith('MM38')
      // The lender takes the loss itself: any live freeze lets it complete the sale.
      await mm.liquidate(0, wallet.address)
      expect((await mm.positions(0)).open).to.eq(false)
    })

    it("the lender's keeper may complete it during the window", async () => {
      const { mm, other } = await evilOrders([0n])
      await mm.orderSetLenderProtection(0, 0, other.address)
      await time.increase(90 * DAY)
      await mm.connect(other).liquidate(0, other.address)
      await time.increase(60)
      await mm.connect(other).liquidate(0, other.address)
      expect((await mm.positions(0)).open).to.eq(false)
    })

    it('after the window anyone may complete it, so a position never stays frozen', async () => {
      const { mm, other } = await evilOrders([0n])
      await time.increase(90 * DAY)
      await mm.connect(other).liquidate(0, other.address)             // starts the window
      await time.increase(24 * 60 * 60 + 1)                           // window over, freeze lapsed
      await mm.connect(other).liquidate(0, other.address)             // renews the freeze
      await time.increase(60)
      await mm.connect(other).liquidate(0, other.address)
      expect((await mm.positions(0)).open).to.eq(false)
    })

    it('unfreezing a recovered position clears the window', async () => {
      const { mm, evil, other } = await evilOrders([0n])
      await time.increase(90 * DAY)
      await mm.connect(other).liquidate(0, other.address)
      expect(await mm.positionUnderwaterSince(0)).to.be.greaterThan(0n)
      // The owner tops the position up well above the debt, then anyone unfreezes it.
      await mm.positionDeposit(0, await evil.getAddress(), 0, expandTo18Decimals(10))
      await mm.unfreeze(0)
      expect(await mm.positionUnderwaterSince(0)).to.eq(0n)
    })

    it('topping up a position above its debt clears the underwater timestamp even without unfreeze()', async () => {
      const { mm, evil, other } = await evilOrders([0n])
      await time.increase(90 * DAY)                                 // debt 4, value 2
      await mm.connect(other).liquidate(0, other.address)
      const firstSince = await mm.positionUnderwaterSince(0)
      expect(firstSince).to.be.greaterThan(0n)

      // Top up by 2.1 units: value (4.1) > debt (4.0), but still < threshold (4.4), so unfreeze() reverts.
      await mm.positionDeposit(0, await evil.getAddress(), 0, ( expandTo18Decimals(21) ) / 10n)
      await expect(mm.unfreeze(0)).to.be.revertedWith('MM27')
      expect(await mm.positionUnderwaterSince(0)).to.eq(0n)

      // 15 days later (> 24h after firstSince), debt is 4.5 > value 4.1: a fresh LENDER_WINDOW must start.
      await time.increase(15 * DAY)
      await mm.connect(other).liquidate(0, other.address)
      expect(await mm.positionUnderwaterSince(0)).to.be.greaterThan(firstSince)
      await time.increase(60)
      await expect(mm.connect(other).liquidate(0, other.address)).to.be.revertedWith('MM38')
    })
  })

})
