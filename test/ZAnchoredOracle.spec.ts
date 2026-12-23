import { ethers } from 'hardhat'
import { expect } from 'chai'
import { loadFixture, time } from '@nomicfoundation/hardhat-network-helpers'
import { completeFixture } from './shared/completeFixture'
import { useRealTimePoolLib } from './shared/realTimePoolLib'
import { encodePriceSqrt, expandTo18Decimals, FeeAmount, getMaxTick, getMinTick, TICK_SPACINGS } from './shared/utilities'

const E18 = 10n ** 18n
const HOUR = 3600
const GRACE = 1800
const usd8 = (n: number) => BigInt(Math.round(n * 100)) * 10n ** 6n
const usd18 = (n: number) => BigInt(Math.round(n * 100)) * 10n ** 16n
const Status = { Ok: 0n, NoFeed: 1n, FeedDown: 2n, SecondDown: 3n, SecondDisagrees: 4n, PoolDown: 5n, PoolDisagrees: 6n }

/**
 * AnchoredOracle values collateral at Chainlink prices, confirmed by a second source and by Dex223's own
 * pool. The case behind it: on Sepolia the WETH pools read $23,149 for weeks with ETH near $1,500, and an
 * oracle that reads only those pools believed them.
 */
describe('AnchoredOracle', () => {
  const deploy = async (name: string, ...args: any[]): Promise<any> => (await ethers.getContractFactory(name)).deploy(...args)

  async function fx() {
    const [owner, other] = await ethers.getSigners()
    const weth = ethers.getAddress('0x' + '11'.repeat(20))
    const usdc = ethers.getAddress('0x' + '22'.repeat(20))
    const weth223 = ethers.getAddress('0x' + '33'.repeat(20))
    const stranger = ethers.getAddress('0x' + '44'.repeat(20))
    const ethFeed = await deploy('MockUsdFeed', 8, usd8(1500))
    const usdcFeed = await deploy('MockUsdFeed', 8, usd8(1))
    const ethSecond = await deploy('MockUsdSource', usd18(1500))
    const pools = await deploy('MockPoolOracle')
    const converter = await deploy('MockOriginConverter')
    await converter.set(weth223, weth)
    // 1 WETH = 1,500 USDC in the pool, for either version of WETH.
    const setPool = async (price: bigint) => {
      for (const w of [weth, weth223]) {
        await pools.set(usdc, w, price * 10n ** 6n, E18)
        await pools.set(w, usdc, E18, price * 10n ** 6n)
      }
    }
    await setPool(1500n)
    const oracle = await deploy('AnchoredOracle', pools.target, converter.target, GRACE, 500)
    await oracle.setToken(weth, 18, ethFeed.target, HOUR, ethSecond.target, HOUR, 200)
    await oracle.setToken(usdc, 6, usdcFeed.target, 86_400, ethers.ZeroAddress, 0, 0)
    return { oracle, owner, other, weth, usdc, weth223, stranger, ethFeed, usdcFeed, ethSecond, pools, converter, setPool }
  }

  // Keep the incident alive for `seconds` by poking inside INCIDENT_GAP.
  async function pokeFor(oracle: any, token: string, seconds: number) {
    await oracle.poke(token)
    for (let t = 0; t < seconds; t += 600) {
      await time.increase(600)
      await oracle.poke(token)
    }
  }

  describe('strict value', () => {
    it('values both directions at the feed prices, across decimals', async () => {
      const { oracle, weth, usdc } = await loadFixture(fx)
      expect(await oracle.getAmountOut(usdc, weth, 2n * E18)).to.eq(3000n * 10n ** 6n)
      expect(await oracle.getAmountOut(weth, usdc, 750n * 10n ** 6n)).to.eq(E18 / 2n)
      expect(await oracle.status(usdc, weth)).to.eq(Status.Ok)
    })

    it('uses the feed, not the pool or the second source, when they differ within the limits', async () => {
      const { oracle, weth, usdc, ethSecond, setPool } = await loadFixture(fx)
      await ethSecond.set(usd18(1520))
      await setPool(1560n)
      expect(await oracle.getAmountOut(usdc, weth, E18)).to.eq(1500n * 10n ** 6n)
    })

    it('accepts the ERC-223 version of a token', async () => {
      const { oracle, weth223, usdc } = await loadFixture(fx)
      expect(await oracle.getAmountOut(usdc, weth223, E18)).to.eq(1500n * 10n ** 6n)
    })

    it('refuses the Sepolia case: the pool held far above the market', async () => {
      const { oracle, weth, usdc, setPool } = await loadFixture(fx)
      await setPool(23149n)
      await expect(oracle.getAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: pool price off')
      await expect(oracle.getAmountOut(weth, usdc, 10n ** 6n)).to.be.revertedWith('AO: pool price off')
      expect(await oracle.status(usdc, weth)).to.eq(Status.PoolDisagrees)
    })

    it('holds the pool to the limit exactly', async () => {
      const { oracle, weth, usdc, pools } = await loadFixture(fx)
      await pools.set(usdc, weth, 1575n * 10n ** 6n, E18) // 5.00%
      expect(await oracle.status(usdc, weth)).to.eq(Status.Ok)
      await pools.set(usdc, weth, 1575n * 10n ** 6n + 1n, E18)
      expect(await oracle.status(usdc, weth)).to.eq(Status.PoolDisagrees)
      await pools.set(usdc, weth, 1425n * 10n ** 6n, E18)
      expect(await oracle.status(usdc, weth)).to.eq(Status.Ok)
      await pools.set(usdc, weth, 1425n * 10n ** 6n - 1n, E18)
      expect(await oracle.status(usdc, weth)).to.eq(Status.PoolDisagrees)
    })

    it('checks the pool the same way for a dust amount', async () => {
      const { oracle, weth, usdc, setPool } = await loadFixture(fx)
      expect(await oracle.getAmountOut(usdc, weth, 1n)).to.eq(0n)
      await setPool(23149n)
      await expect(oracle.getAmountOut(usdc, weth, 1n)).to.be.revertedWith('AO: pool price off')
    })

    it('refuses when the second source is apart, stale, or broken', async () => {
      const { oracle, weth, usdc, ethSecond } = await loadFixture(fx)
      await ethSecond.set(usd18(1530)) // 2.00%
      expect(await oracle.status(usdc, weth)).to.eq(Status.Ok)
      await ethSecond.set(usd18(1530.01))
      await expect(oracle.getAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: sources disagree')
      await ethSecond.set(usd18(1500))
      await ethSecond.setUpdatedAt((await time.latest()) - HOUR - 60)
      await expect(oracle.getAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: second source down')
      await ethSecond.set(usd18(1500))
      await ethSecond.setBroken(true)
      await expect(oracle.getAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: second source down')
    })

    it('refuses a feed that is stale, from the future, zero, negative, absurd, or broken', async () => {
      const { oracle, weth, usdc, ethFeed } = await loadFixture(fx)
      const down = () => expect(oracle.getAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: feed down')
      await ethFeed.setUpdatedAt((await time.latest()) - HOUR - 60)
      await down()
      await ethFeed.setUpdatedAt((await time.latest()) + 1000)
      await down()
      await ethFeed.setUpdatedAt(0)
      await down()
      for (const bad of [0n, -1n, 2n ** 255n - 1n]) {
        await ethFeed.set(bad)
        await down()
      }
      await ethFeed.set(usd8(1500))
      await ethFeed.setBroken(true)
      await down()
    })

    it('refuses when Dex223 has no pool for the pair', async () => {
      const { oracle, weth, usdc, pools } = await loadFixture(fx)
      await pools.setBroken(true)
      await expect(oracle.getAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: no pool price')
    })

    it('refuses a token without a feed, a zero amount, and a token against itself', async () => {
      const { oracle, weth, weth223, usdc, stranger } = await loadFixture(fx)
      await expect(oracle.getAmountOut(usdc, stranger, E18)).to.be.revertedWith('AO: no feed')
      await expect(oracle.getAmountOut(stranger, weth, E18)).to.be.revertedWith('AO: no feed')
      await expect(oracle.getAmountOut(usdc, weth, 0n)).to.be.revertedWith('AO: zero amount')
      await expect(oracle.getAmountOut(weth, weth223, E18)).to.be.revertedWith('AO: identical tokens')
    })
  })

  describe('liquidation value', () => {
    it('does not depend on the Dex223 pool', async () => {
      const { oracle, weth, usdc, pools, setPool } = await loadFixture(fx)
      await setPool(23149n)
      expect(await oracle.getLiquidationAmountOut(usdc, weth, E18)).to.eq(1500n * 10n ** 6n)
      await pools.setBroken(true)
      expect(await oracle.getLiquidationAmountOut(usdc, weth, E18)).to.eq(1500n * 10n ** 6n)
    })

    it('waits out the grace period, then takes the lower price for collateral', async () => {
      const { oracle, weth, usdc, ethFeed, ethSecond } = await loadFixture(fx)
      await ethSecond.set(usd18(1000))
      await expect(oracle.getLiquidationAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: liquidation grace')
      await oracle.poke(weth)
      await expect(oracle.getLiquidationAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: liquidation grace')
      await pokeFor(oracle, weth, GRACE)
      expect(await oracle.getLiquidationAmountOut(usdc, weth, E18)).to.eq(1000n * 10n ** 6n)
      await ethFeed.set(usd8(900))
      await ethSecond.set(usd18(1000))
      expect(await oracle.getLiquidationAmountOut(usdc, weth, E18)).to.eq(900n * 10n ** 6n)
    })

    it('takes the higher price for the debt asset, so the position is valued lower', async () => {
      const { oracle, weth, usdc, ethSecond } = await loadFixture(fx)
      await ethSecond.set(usd18(2000))
      await pokeFor(oracle, weth, GRACE)
      // 1,000 USDC of collateral against a WETH debt: 0.5 WETH at $2,000, not 0.667 at $1,500.
      expect(await oracle.getLiquidationAmountOut(weth, usdc, 1000n * 10n ** 6n)).to.eq(E18 / 2n)
    })

    it('uses whichever source still works, and reverts when none does', async () => {
      const { oracle, weth, usdc, ethFeed, ethSecond } = await loadFixture(fx)
      await ethFeed.setBroken(true)
      await pokeFor(oracle, weth, GRACE)
      await ethSecond.set(usd18(1450))
      expect(await oracle.getLiquidationAmountOut(usdc, weth, E18)).to.eq(1450n * 10n ** 6n)
      await ethSecond.setBroken(true)
      await expect(oracle.getLiquidationAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: no working source')
      await ethFeed.setBroken(false)
      await ethFeed.set(usd8(1480))
      expect(await oracle.getLiquidationAmountOut(usdc, weth, E18)).to.eq(1480n * 10n ** 6n)
    })

    it('starts the grace period over after a gap in the pokes', async () => {
      const { oracle, weth, usdc, ethSecond } = await loadFixture(fx)
      await ethSecond.setBroken(true)
      await pokeFor(oracle, weth, GRACE)
      expect(await oracle.getLiquidationAmountOut(usdc, weth, E18)).to.be.gt(0n)
      await time.increase(15 * 60 + 60)
      await expect(oracle.getLiquidationAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: liquidation grace')
      await oracle.poke(weth)
      await expect(oracle.getLiquidationAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: liquidation grace')
    })

    it('a poke while the sources agree clears the record', async () => {
      const { oracle, weth, usdc, weth223, ethSecond, ethFeed, other } = await loadFixture(fx)
      await ethSecond.set(usd18(1000))
      await expect(oracle.connect(other).poke(weth223)).to.emit(oracle, 'IncidentSeen')
      await ethSecond.set(usd18(1500))
      await expect(oracle.poke(weth)).to.emit(oracle, 'IncidentCleared').withArgs(weth)
      expect((await oracle.incidents(weth)).since).to.eq(0n)
      await expect(oracle.poke(weth)).to.not.emit(oracle, 'IncidentCleared')
      await ethFeed.setBroken(true)
      await time.increase(GRACE)
      await expect(oracle.getLiquidationAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: liquidation grace')
    })

    it('refuses an unsupported token and a poke for one', async () => {
      const { oracle, weth, usdc, stranger } = await loadFixture(fx)
      await expect(oracle.getLiquidationAmountOut(usdc, stranger, E18)).to.be.revertedWith('AO: no feed')
      await expect(oracle.poke(stranger)).to.be.revertedWith('AO: no feed')
      await expect(oracle.getLiquidationAmountOut(usdc, weth, 0n)).to.be.revertedWith('AO: zero amount')
    })
  })

  describe('owner', () => {
    it('only the owner changes settings, and a transfer needs acceptance', async () => {
      const { oracle, owner, other, weth, ethFeed } = await loadFixture(fx)
      const o = oracle.connect(other)
      await expect(o.setToken(weth, 18, ethFeed.target, HOUR, ethers.ZeroAddress, 0, 0)).to.be.revertedWith('AO: not owner')
      await expect(o.removeToken(weth)).to.be.revertedWith('AO: not owner')
      await expect(o.setMaxPoolDeviation(100)).to.be.revertedWith('AO: not owner')
      await expect(o.transferOwnership(other.address)).to.be.revertedWith('AO: not owner')
      await oracle.transferOwnership(other.address)
      expect(await oracle.owner()).to.eq(owner.address)
      await expect(oracle.acceptOwnership()).to.be.revertedWith('AO: not pending owner')
      await o.acceptOwnership()
      expect(await oracle.owner()).to.eq(other.address)
    })

    it('refuses a token whose sources do not agree now, and keeps the old config', async () => {
      const { oracle, weth, usdc, ethFeed, ethSecond } = await loadFixture(fx)
      await ethSecond.set(usd18(1000))
      await expect(oracle.setToken(weth, 18, ethFeed.target, 2 * HOUR, ethSecond.target, HOUR, 200)).to.be.revertedWith('AO: sources not ready')
      expect((await oracle.tokens(weth)).feedMaxAge).to.eq(BigInt(HOUR))
      await ethSecond.set(usd18(1500))
      expect(await oracle.status(usdc, weth)).to.eq(Status.Ok)
    })

    it('checks its limits', async () => {
      const { oracle, weth, other, ethFeed, ethSecond, pools, converter } = await loadFixture(fx)
      const Z = ethers.ZeroAddress
      const f = ethFeed.target
      const s = ethSecond.target
      const bad: [any[], string][] = [
        [[Z, 18, f, HOUR, Z, 0, 0], 'AO: not a contract'],
        [[weth, 18, other.address, HOUR, Z, 0, 0], 'AO: not a contract'],
        [[weth, 25, f, HOUR, Z, 0, 0], 'AO: bad decimals'],
        [[weth, 18, f, 0, Z, 0, 0], 'AO: bad age'],
        [[weth, 18, f, 2 * 86_400 + 1, Z, 0, 0], 'AO: bad age'],
        [[weth, 18, f, HOUR, other.address, HOUR, 200], 'AO: not a contract'],
        [[weth, 18, f, HOUR, s, 0, 200], 'AO: bad age'],
        [[weth, 18, f, HOUR, s, HOUR, 0], 'AO: bad deviation'],
        [[weth, 18, f, HOUR, s, HOUR, 2001], 'AO: bad deviation'],
        [[weth, 18, f, HOUR, Z, 0, 200], 'AO: no second source'],
      ]
      for (const [args, reason] of bad) await expect(oracle.setToken(...args)).to.be.revertedWith(reason)
      await expect(oracle.setMaxPoolDeviation(0)).to.be.revertedWith('AO: bad deviation')
      await expect(oracle.setMaxPoolDeviation(2001)).to.be.revertedWith('AO: bad deviation')
      await expect(oracle.transferOwnership(Z)).to.be.revertedWith('AO: zero owner')
      const F = await ethers.getContractFactory('AnchoredOracle')
      await expect(F.deploy(other.address, converter.target, GRACE, 500)).to.be.revertedWith('AO: not a contract')
      await expect(F.deploy(pools.target, converter.target, 60, 500)).to.be.revertedWith('AO: bad grace')
      await expect(F.deploy(pools.target, converter.target, 86_401, 500)).to.be.revertedWith('AO: bad grace')
    })

    it('a removed token has no price', async () => {
      const { oracle, weth, usdc, stranger } = await loadFixture(fx)
      await oracle.removeToken(weth)
      await expect(oracle.getAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: no feed')
      await expect(oracle.removeToken(stranger)).to.be.revertedWith('AO: unknown token')
    })

    it('passes the pool search through', async () => {
      const { oracle, pools, weth, usdc } = await loadFixture(fx)
      expect(await oracle.findPoolWithHighestLiquidity(weth, usdc)).to.deep.eq([pools.target, 7n, 3000n])
    })
  })

  describe('with the real pools, pool oracle and margin module', () => {
    const DAY = 86_400
    const WINDOW = 1800

    async function real() {
      const { factory, router, tokens, converter, nft } = await loadFixture(completeFixture)
      const [wallet] = await ethers.getSigners()
      await useRealTimePoolLib(factory)
      const [base, collat, , base223, collat223] = tokens
      const baseFirst = base.target.toString().toLowerCase() < collat.target.toString().toLowerCase()
      const [t0, t1, w0, w1] = baseFirst ? [base, collat, base223, collat223] : [collat, base, collat223, base223]
      const now = await time.latest()
      await nft.createAndInitializePoolIfNecessary(t0.target, t1.target, w0.target, w1.target, FeeAmount.MEDIUM, encodePriceSqrt(1n, 1n))
      for (const t of [t0, t1]) await t.approve(nft.target, ethers.MaxUint256)
      const TS = TICK_SPACINGS[FeeAmount.MEDIUM]
      await nft.mint({
        token0: t0.target, token1: t1.target, fee: FeeAmount.MEDIUM, tickLower: getMinTick(TS), tickUpper: getMaxTick(TS),
        amount0Desired: expandTo18Decimals(1000), amount1Desired: expandTo18Decimals(1000), amount0Min: 0, amount1Min: 0,
        recipient: wallet.address, deadline: BigInt(now + HOUR),
      })
      const poolAddress = await factory.getPool(t0.target, t1.target, FeeAmount.MEDIUM)
      await (await ethers.getContractAt('contracts/interfaces/IUniswapV3Pool.sol:IUniswapV3Pool', poolAddress)).increaseObservationCardinalityNext(16)
      await time.increase(WINDOW)

      // Buy collateral with the base asset, which raises the collateral's pool price, and hold it a window.
      const pump = async (amount: bigint) => {
        await base.approve(router.target, ethers.MaxUint256)
        await router.exactInputSingle({
          tokenIn: base.target, tokenOut: collat.target, fee: FeeAmount.MEDIUM, recipient: wallet.address,
          deadline: BigInt((await time.latest()) + HOUR), amountIn: amount, amountOutMinimum: 0, sqrtPriceLimitX96: 0, prefer223Out: false,
        })
        await time.increase(WINDOW + 60)
      }

      const poolOracle = await deploy('contracts/dex-core/Dex223Oracle.sol:Oracle', factory.target, WINDOW)
      const feeds = { base: await deploy('MockUsdFeed', 8, usd8(1)), collat: await deploy('MockUsdFeed', 8, usd8(1)) }
      const oracle = await deploy('AnchoredOracle', poolOracle.target, converter.target, GRACE, 500)
      await oracle.setToken(base.target, 18, feeds.base.target, DAY, ethers.ZeroAddress, 0, 0)
      await oracle.setToken(collat.target, 18, feeds.collat.target, DAY, ethers.ZeroAddress, 0, 0)
      return { factory, router, base, collat, collat223, converter, wallet, poolAddress, pump, poolOracle, oracle, feeds }
    }

    async function withOrder() {
      const c = await real()
      const mm: any = await deploy('MarginModule', c.factory.target, c.router.target, c.oracle.target)
      const list = [c.base.target.toString(), c.collat.target.toString()]
      await mm.addTokenlist(list, false)
      await mm.createOrder({
        whitelistId: ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['bool', 'address[]'], [false, list])),
        interestRate: 10n, duration: BigInt(30 * DAY), minLoan: 1n,
        liquidationRewardAmount: E18 / 1000n, liquidationRewardAsset: c.base.target, asset: c.base.target,
        deadline: BigInt((await time.latest()) + 365 * DAY), currencyLimit: 5n, leverage: 5n,
        oracle: c.oracle.target, collateral: [c.collat.target],
      })
      await mm.setOrderStatus(0, true)
      await c.base.approve(mm.target, ethers.MaxUint256)
      await c.collat.approve(mm.target, ethers.MaxUint256)
      await mm.orderDepositToken(0, expandTo18Decimals(100))
      return { ...c, mm }
    }

    it('agrees with a healthy pool and refuses a pumped one, which the pool oracle believes', async () => {
      const { oracle, poolOracle, base, collat, pump } = await loadFixture(real)
      expect(await oracle.getAmountOut(base.target, collat.target, E18)).to.eq(E18)
      await pump(expandTo18Decimals(1000))
      expect(await poolOracle.getAmountOut(base.target, collat.target, E18)).to.be.gt(3n * E18)
      await expect(oracle.getAmountOut(base.target, collat.target, E18)).to.be.revertedWith('AO: pool price off')
      expect(await oracle.getLiquidationAmountOut(base.target, collat.target, E18)).to.eq(E18)
    })

    it('resolves a real ERC-223 wrapper through the real converter', async () => {
      const { oracle, base, collat, collat223, converter } = await loadFixture(real)
      expect(await converter.getERC20OriginFor(collat223.target)).to.eq(collat.target)
      expect(await oracle.getAmountOut(base.target, collat223.target, E18)).to.eq(E18)
    })

    it('the margin module lends at the anchored value and not against a pumped pool', async () => {
      const { mm, pump } = await loadFixture(withOrder)
      await mm.takeLoan(0, E18, 0, E18)
      expect(await mm.subjectToLiquidation(0)).to.eq(false)
      await pump(expandTo18Decimals(1000))
      await expect(mm.takeLoan(0, E18, 0, E18)).to.be.revertedWith('AO: pool price off')
    })

    it('DOCUMENTS: today\'s margin module cannot value a position while the pool is off', async () => {
      // It calls getAmountOut for liquidations too. The next version has to call getLiquidationAmountOut.
      const { mm, pump } = await loadFixture(withOrder)
      await mm.takeLoan(0, E18, 0, E18)
      await pump(expandTo18Decimals(1000))
      await expect(mm.subjectToLiquidation(0)).to.be.revertedWith('AO: pool price off')
    })
  })
})

describe('UniswapV3TwapSource', () => {
  const deploy = async (name: string, ...args: any[]): Promise<any> => (await ethers.getContractFactory(name)).deploy(...args)
  const WINDOW = 1800
  const L = 10n ** 18n

  // A WETH/USDC pool at about $1,500, with either token first. Raw price is token1 units per token0 unit.
  async function pair(wethFirst: boolean) {
    let weth = await deploy('MockDecimalsToken', 18)
    let usdc = await deploy('MockDecimalsToken', 6)
    // Uniswap sorts tokens by address, and the price direction follows from it.
    while (BigInt(weth.target) < BigInt(usdc.target) !== wethFirst) {
      weth = await deploy('MockDecimalsToken', 18)
      usdc = await deploy('MockDecimalsToken', 6)
    }
    const pool = await deploy('MockObservedPool', ...(wethFirst ? [weth.target, usdc.target] : [usdc.target, weth.target]))
    const tick = Math.round(Math.log(1500 * 1e6 / 1e18) / Math.log(1.0001)) * (wethFirst ? 1 : -1)
    await pool.set(tick, L, 2 * WINDOW)
    return { weth, usdc, pool, tick }
  }

  it('prices WETH against USDC with either token first', async () => {
    for (const wethFirst of [true, false]) {
      const { weth, usdc, pool } = await pair(wethFirst)
      const source = await deploy('UniswapV3TwapSource', pool.target, weth.target, WINDOW, L / 2n)
      expect(await source.stable()).to.eq(usdc.target)
      const [price, updatedAt] = await source.priceUsd(weth.target)
      expect(price).to.be.closeTo(usd18(1500), usd18(0.3))
      expect(updatedAt).to.eq(BigInt(await time.latest()))
      await expect(source.priceUsd(usdc.target)).to.be.revertedWith('TS: other token')
    }
  })

  it('works as the second source, and stops new loans when the two part', async () => {
    const { weth, usdc, pool, tick } = await pair(true)
    const source = await deploy('UniswapV3TwapSource', pool.target, weth.target, WINDOW, L / 2n)
    const ethFeed = await deploy('MockUsdFeed', 8, usd8(1500))
    const usdcFeed = await deploy('MockUsdFeed', 8, usd8(1))
    const pools = await deploy('MockPoolOracle')
    await pools.set(usdc.target, weth.target, 1500n * 10n ** 6n, E18)
    const oracle = await deploy('AnchoredOracle', pools.target, (await deploy('MockOriginConverter')).target, GRACE, 500)
    await oracle.setToken(weth.target, 18, ethFeed.target, HOUR, source.target, 60, 200)
    await oracle.setToken(usdc.target, 6, usdcFeed.target, 86_400, ethers.ZeroAddress, 0, 0)
    expect(await oracle.getAmountOut(usdc.target, weth.target, E18)).to.eq(1500n * 10n ** 6n)
    await pool.set(tick + 300, L, 2 * WINDOW) // about 3% up
    await expect(oracle.getAmountOut(usdc.target, weth.target, E18)).to.be.revertedWith('AO: sources disagree')
    await pool.set(tick, L / 4n, 2 * WINDOW)
    await expect(oracle.getAmountOut(usdc.target, weth.target, E18)).to.be.revertedWith('AO: second source down')
  })

  it('has no price from a thin or empty pool, or a history shorter than the window', async () => {
    const { weth, pool, tick } = await pair(true)
    const source = await deploy('UniswapV3TwapSource', pool.target, weth.target, WINDOW, L / 2n)
    for (const liquidity of [L / 3n, 1n, 0n]) {
      await pool.set(tick, liquidity, 2 * WINDOW)
      await expect(source.priceUsd(weth.target)).to.be.revertedWith('TS: thin pool')
    }
    await pool.set(tick, L, WINDOW - 1)
    await expect(source.priceUsd(weth.target)).to.be.revertedWith('OLD')
  })

  it('checks its settings', async () => {
    const { weth, pool } = await pair(true)
    const other = await deploy('MockDecimalsToken', 18)
    const F = await ethers.getContractFactory('UniswapV3TwapSource')
    await expect(F.deploy(pool.target, weth.target, 599, 1n)).to.be.revertedWith('TS: bad window')
    await expect(F.deploy(pool.target, weth.target, 86_401, 1n)).to.be.revertedWith('TS: bad window')
    await expect(F.deploy(pool.target, weth.target, WINDOW, 0n)).to.be.revertedWith('TS: no liquidity floor')
    await expect(F.deploy(pool.target, other.target, WINDOW, 1n)).to.be.revertedWith('TS: token not in pool')
    const odd = await deploy('MockDecimalsToken', 25)
    const oddPool = await deploy('MockObservedPool', odd.target, weth.target)
    await expect(F.deploy(oddPool.target, odd.target, WINDOW, 1n)).to.be.revertedWith('TS: bad decimals')
  })
})
