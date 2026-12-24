import { ethers } from 'hardhat'
import { expect } from 'chai'
import { loadFixture, setCode, takeSnapshot, time } from '@nomicfoundation/hardhat-network-helpers'
import { completeFixture } from './shared/completeFixture'
import { useRealTimePoolLib } from './shared/realTimePoolLib'
import { encodePriceSqrt, expandTo18Decimals, FeeAmount, getMaxTick, getMinTick, TICK_SPACINGS } from './shared/utilities'

const E18 = 10n ** 18n
const HOUR = 3600
const GRACE = 1800
const BLIND = 6 * HOUR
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

    it('accepts a token created as ERC-223, configured under its ERC-20 wrapper', async () => {
      const { oracle, weth, usdc, stranger, converter } = await loadFixture(fx)
      await converter.setWrapper(stranger, weth)
      expect(await oracle.getLiquidationAmountOut(usdc, stranger, E18)).to.eq(1500n * 10n ** 6n)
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
    it('uses a fresh feed whatever the Dex223 pool and the second source do', async () => {
      const { oracle, weth, usdc, pools, setPool, ethFeed, ethSecond } = await loadFixture(fx)
      const value = () => oracle.getLiquidationAmountOut(usdc, weth, E18)
      await setPool(23149n)
      expect(await value()).to.eq(1500n * 10n ** 6n)
      await pools.setBroken(true)
      expect(await value()).to.eq(1500n * 10n ** 6n)
      await ethSecond.set(usd18(300))
      expect(await value()).to.eq(1500n * 10n ** 6n)
      await ethSecond.setBroken(true)
      expect(await value()).to.eq(1500n * 10n ** 6n)
      // A crash the second source has not caught up with.
      await ethSecond.setBroken(false)
      await ethFeed.set(usd8(900))
      expect(await value()).to.eq(900n * 10n ** 6n)
    })

    it('uses the second source once the feed has been down for the grace period', async () => {
      const { oracle, weth, usdc, ethFeed, ethSecond } = await loadFixture(fx)
      await ethFeed.setBroken(true)
      const value = () => oracle.getLiquidationAmountOut(usdc, weth, E18)
      await expect(value()).to.be.revertedWith('AO: liquidation grace')
      await oracle.poke(weth)
      await expect(value()).to.be.revertedWith('AO: liquidation grace')
      await pokeFor(oracle, weth, GRACE)
      await ethSecond.set(usd18(1450))
      expect(await value()).to.eq(1450n * 10n ** 6n)
      expect(await oracle.getLiquidationAmountOut(weth, usdc, 725n * 10n ** 6n)).to.eq(E18 / 2n)
      await ethSecond.setBroken(true)
      await expect(value()).to.be.revertedWith('AO: no working source')
      await ethFeed.setBroken(false)
      await ethFeed.set(usd8(1480))
      expect(await value()).to.eq(1480n * 10n ** 6n)
    })

    it('has no price for a token without a second source while its feed is down', async () => {
      const { oracle, weth, usdc, usdcFeed } = await loadFixture(fx)
      await usdcFeed.setBroken(true)
      await pokeFor(oracle, usdc, GRACE)
      await expect(oracle.getLiquidationAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: no working source')
    })

    it('starts the grace period over after a gap in the pokes', async () => {
      const { oracle, weth, usdc, ethFeed, ethSecond } = await loadFixture(fx)
      await ethFeed.setBroken(true)
      await pokeFor(oracle, weth, GRACE)
      await ethSecond.set(usd18(1500))
      expect(await oracle.getLiquidationAmountOut(usdc, weth, E18)).to.be.gt(0n)
      await time.increase(15 * 60 + 60)
      await expect(oracle.getLiquidationAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: liquidation grace')
      await oracle.poke(weth)
      await expect(oracle.getLiquidationAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: liquidation grace')
    })

    it('a poke while the feed works clears the record; a bad second source starts none', async () => {
      const { oracle, weth, weth223, ethSecond, ethFeed, other } = await loadFixture(fx)
      await ethSecond.setBroken(true)
      await expect(oracle.poke(weth)).to.not.emit(oracle, 'IncidentSeen')
      await ethFeed.setBroken(true)
      await expect(oracle.connect(other).poke(weth223)).to.emit(oracle, 'IncidentSeen')
      expect((await oracle.incidents(weth)).since).to.be.gt(0n)
      await ethFeed.setBroken(false)
      await expect(oracle.poke(weth)).to.emit(oracle, 'IncidentCleared').withArgs(weth)
      expect((await oracle.incidents(weth)).since).to.eq(0n)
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

    it('refuses a token whose sources do not agree now', async () => {
      const { oracle, stranger, ethFeed, ethSecond } = await loadFixture(fx)
      await ethSecond.set(usd18(1000))
      await expect(oracle.setToken(stranger, 18, ethFeed.target, HOUR, ethSecond.target, HOUR, 200)).to.be.revertedWith('AO: sources not ready')
      expect((await oracle.tokens(stranger)).feed).to.eq(ethers.ZeroAddress)
    })

    it('refuses decimals that differ from what the token reports', async () => {
      const { oracle, usdcFeed } = await loadFixture(fx)
      const six = await deploy('MockDecimalsToken', 6)
      await expect(oracle.setToken(six.target, 18, usdcFeed.target, HOUR, ethers.ZeroAddress, 0, 0)).to.be.revertedWith('AO: bad decimals')
      await oracle.setToken(six.target, 6, usdcFeed.target, HOUR, ethers.ZeroAddress, 0, 0)
    })

    it('a stolen owner key cannot reprice a configured token at once', async () => {
      const { oracle, weth, usdc, ethFeed } = await loadFixture(fx)
      const fake = await deploy('MockUsdFeed', 8, usd8(1))
      const change = () => oracle.setToken(weth, 18, fake.target, HOUR, ethers.ZeroAddress, 0, 0)
      await expect(change()).to.emit(oracle, 'ChangeQueued')
      expect(await oracle.getLiquidationAmountOut(usdc, weth, E18)).to.eq(1500n * 10n ** 6n)
      await expect(change()).to.be.revertedWith('AO: change waiting')
      await time.increase(2 * 86_400)
      // A different change has to wait for itself.
      await expect(oracle.setToken(weth, 18, fake.target, 2 * HOUR, ethers.ZeroAddress, 0, 0)).to.emit(oracle, 'ChangeQueued')
      expect((await oracle.tokens(weth)).feed).to.eq(ethFeed.target)
      await fake.set(usd8(1))
      await change()
      expect((await oracle.tokens(weth)).feed).to.eq(fake.target)
    })

    it('refuses the ERC-223 version of a configured token as if it were a new one', async () => {
      const { oracle, weth, weth223, usdc, stranger, converter } = await loadFixture(fx)
      const fake = await deploy('MockUsdFeed', 8, usd8(1))
      const set = (t: string) => oracle.setToken(t, 18, fake.target, HOUR, ethers.ZeroAddress, 0, 0)
      await expect(set(weth223)).to.be.revertedWith('AO: use the ERC-20 address')
      await converter.setWrapper(stranger, weth)
      await expect(set(stranger)).to.be.revertedWith('AO: use the ERC-20 address')
      expect(await oracle.getLiquidationAmountOut(usdc, weth223, E18)).to.eq(1500n * 10n ** 6n)
    })

    it('after setup, a new token waits too', async () => {
      const { oracle, other, stranger, ethFeed } = await loadFixture(fx)
      await expect(oracle.connect(other).finishSetup()).to.be.revertedWith('AO: not owner')
      await oracle.finishSetup()
      const add = () => oracle.setToken(stranger, 18, ethFeed.target, HOUR, ethers.ZeroAddress, 0, 0)
      await expect(add()).to.emit(oracle, 'ChangeQueued')
      expect((await oracle.tokens(stranger)).feed).to.eq(ethers.ZeroAddress)
      await time.increase(2 * 86_400)
      await ethFeed.set(usd8(1500))
      await expect(add()).to.emit(oracle, 'TokenSet')
    })

    it('replaces a feed at once when it has been down for the grace period', async () => {
      const { oracle, weth, usdc, usdcFeed } = await loadFixture(fx)
      await oracle.finishSetup()
      const next = await deploy('MockUsdFeed', 8, usd8(1))
      const replace = () => oracle.setToken(usdc, 6, next.target, 86_400, ethers.ZeroAddress, 0, 0)
      await usdcFeed.setBroken(true)
      await expect(replace()).to.emit(oracle, 'ChangeQueued')
      await pokeFor(oracle, usdc, GRACE)
      await expect(replace()).to.emit(oracle, 'TokenSet')
      expect(await oracle.getLiquidationAmountOut(usdc, weth, E18)).to.eq(1500n * 10n ** 6n)
    })

    it('waits when the feed has recovered, even if nobody has poked since', async () => {
      const { oracle, weth, usdc, ethFeed, ethSecond } = await loadFixture(fx)
      await oracle.finishSetup()
      const fake = await deploy('MockUsdFeed', 8, usd8(1))
      await ethFeed.setBroken(true)
      await ethSecond.setBroken(true)
      await pokeFor(oracle, weth, BLIND)
      await ethFeed.setBroken(false)
      await ethFeed.set(usd8(1500))
      await expect(oracle.setToken(weth, 18, fake.target, HOUR, ethers.ZeroAddress, 0, 0)).to.emit(oracle, 'ChangeQueued')
      expect(await oracle.getLiquidationAmountOut(usdc, weth, E18)).to.eq(1500n * 10n ** 6n)
    })

    it('waits while the second source works or has only just failed, and not once both have been down', async () => {
      const { oracle, weth, usdc, ethFeed, ethSecond } = await loadFixture(fx)
      await oracle.finishSetup()
      const next = await deploy('MockUsdFeed', 8, usd8(1400))
      const replace = () => oracle.setToken(weth, 18, next.target, HOUR, ethers.ZeroAddress, 0, 0)
      await ethFeed.setBroken(true)
      await pokeFor(oracle, weth, GRACE)
      await ethSecond.set(usd18(1500))
      await expect(replace()).to.emit(oracle, 'ChangeQueued')
      expect(await oracle.getLiquidationAmountOut(usdc, weth, E18)).to.eq(1500n * 10n ** 6n)
      await expect(replace()).to.be.revertedWith('AO: change waiting')
      await ethSecond.setBroken(true)
      await expect(replace()).to.be.revertedWith('AO: change waiting')
      // A second source that comes back for one poke starts its count over.
      await pokeFor(oracle, weth, BLIND - 600)
      await ethSecond.setBroken(false)
      await ethSecond.set(usd18(1500))
      await oracle.poke(weth)
      await ethSecond.setBroken(true)
      await pokeFor(oracle, weth, BLIND - 600)
      await expect(replace()).to.be.revertedWith('AO: change waiting')
      await pokeFor(oracle, weth, 600)
      await next.set(usd8(1400))
      await expect(replace()).to.emit(oracle, 'TokenSet')
      expect(await oracle.getLiquidationAmountOut(usdc, weth, E18)).to.eq(1400n * 10n ** 6n)
    })

    it('counts a source that returns malformed data as down, and can replace it', async () => {
      const { oracle, weth, usdc, ethFeed, ethSecond } = await loadFixture(fx)
      const next = await deploy('MockUsdFeed', 8, usd8(1500))
      // STOP: every call succeeds and returns no data.
      await setCode(ethSecond.target, '0x00')
      await setCode(ethFeed.target, '0x00')
      expect(await oracle.status(usdc, weth)).to.eq(Status.FeedDown)
      await pokeFor(oracle, weth, BLIND)
      await next.set(usd8(1500))
      await expect(oracle.getLiquidationAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: no working source')
      await expect(oracle.setToken(weth, 18, next.target, HOUR, ethers.ZeroAddress, 0, 0)).to.emit(oracle, 'TokenSet')
      expect(await oracle.getLiquidationAmountOut(usdc, weth, E18)).to.eq(1500n * 10n ** 6n)
    })

    it('after setup, a lowered pool limit can be undone at once until it is locked in', async () => {
      const { oracle, other } = await loadFixture(fx)
      await oracle.finishSetup()
      await oracle.setMaxPoolDeviation(300)
      await time.increase(5 * 86_400)
      await expect(oracle.setMaxPoolDeviation(500)).to.emit(oracle, 'MaxPoolDeviationSet').withArgs(500)
      await oracle.setMaxPoolDeviation(300)
      await expect(oracle.connect(other).lockPoolDeviation()).to.be.revertedWith('AO: not owner')
      await oracle.setMaxPoolDeviation(2000)
      await time.increase(2 * 86_400)
      await expect(oracle.lockPoolDeviation()).to.emit(oracle, 'PoolDeviationLocked').withArgs(300)
      // The lock voids a raise that was queued and ready.
      await expect(oracle.setMaxPoolDeviation(2000)).to.emit(oracle, 'ChangeQueued')
      await expect(oracle.setMaxPoolDeviation(500)).to.emit(oracle, 'ChangeQueued')
      expect(await oracle.maxPoolDeviationBps()).to.eq(300n)
      await time.increase(2 * 86_400)
      await expect(oracle.setMaxPoolDeviation(500)).to.emit(oracle, 'MaxPoolDeviationSet').withArgs(500)
      expect(await oracle.approvedPoolDeviationBps()).to.eq(500n)
    })

    it('refuses a poke without the gas to read the sources', async () => {
      const { oracle, weth, ethFeed } = await loadFixture(fx)
      await ethFeed.setBroken(true)
      await expect(oracle.poke(weth, { gasLimit: 250_000 })).to.be.revertedWith('AO: low gas')
      await oracle.poke(weth)
      expect((await oracle.incidents(weth)).blindSince).to.eq(0n)
    })

    it('applying one change voids the others queued for that token', async () => {
      const { oracle, weth, usdc } = await loadFixture(fx)
      const a = await deploy('MockUsdFeed', 8, usd8(1))
      const b = await deploy('MockUsdFeed', 8, usd8(1))
      const set = (f: any) => oracle.setToken(usdc, 6, f.target, 86_400, ethers.ZeroAddress, 0, 0)
      await set(a)
      await set(b)
      await oracle.removeToken(usdc)
      await oracle.removeToken(weth)
      await time.increase(2 * 86_400)
      await a.set(usd8(1))
      await b.set(usd8(1))
      await expect(set(b)).to.emit(oracle, 'TokenSet')
      await expect(set(a)).to.emit(oracle, 'ChangeQueued')
      await expect(oracle.removeToken(usdc)).to.emit(oracle, 'ChangeQueued')
      expect((await oracle.tokens(usdc)).feed).to.eq(b.target)
      await expect(oracle.removeToken(weth)).to.emit(oracle, 'TokenRemoved')
    })

    it('never changes decimals without the wait', async () => {
      const { oracle, usdc, usdcFeed } = await loadFixture(fx)
      const next = await deploy('MockUsdFeed', 8, usd8(1))
      await usdcFeed.setBroken(true)
      await pokeFor(oracle, usdc, GRACE)
      await expect(oracle.setToken(usdc, 18, next.target, 86_400, ethers.ZeroAddress, 0, 0)).to.emit(oracle, 'ChangeQueued')
      expect((await oracle.tokens(usdc)).tokenDecimals).to.eq(6n)
    })

    it('a change applied at once cannot be applied again later from its old entry', async () => {
      const { oracle, usdc, usdcFeed } = await loadFixture(fx)
      const first = await deploy('MockUsdFeed', 8, usd8(1))
      const later = await deploy('MockUsdFeed', 8, usd8(1))
      const set = (f: any) => oracle.setToken(usdc, 6, f.target, 86_400, ethers.ZeroAddress, 0, 0)
      await usdcFeed.setBroken(true)
      await set(first)
      await pokeFor(oracle, usdc, GRACE)
      await expect(set(first)).to.emit(oracle, 'TokenSet')
      await set(later)
      await time.increase(2 * 86_400)
      await later.set(usd8(1))
      await expect(set(later)).to.emit(oracle, 'TokenSet')
      await first.set(usd8(1))
      await expect(set(first)).to.emit(oracle, 'ChangeQueued')
      expect((await oracle.tokens(usdc)).feed).to.eq(later.target)
    })

    it('a token set under its ERC-223 address can still be changed once its wrapper is configured', async () => {
      const { oracle, usdc, stranger, converter } = await loadFixture(fx)
      const wrapper = ethers.getAddress('0x' + '55'.repeat(20))
      const old = await deploy('MockUsdFeed', 8, usd8(5))
      const next = await deploy('MockUsdFeed', 8, usd8(6))
      const set = (t: string, f: any) => oracle.setToken(t, 18, f.target, HOUR, ethers.ZeroAddress, 0, 0)
      await set(stranger, old)
      await converter.setWrapper(stranger, wrapper)
      await set(wrapper, next)
      await old.setBroken(true)
      await pokeFor(oracle, stranger, GRACE)
      await next.set(usd8(6))
      await expect(set(stranger, next)).to.emit(oracle, 'TokenSet')
      expect(await oracle.getLiquidationAmountOut(usdc, stranger, E18)).to.eq(6n * 10n ** 6n)
    })

    it('after setup, a higher pool limit waits and a lower one does not', async () => {
      const { oracle } = await loadFixture(fx)
      await expect(oracle.setMaxPoolDeviation(400)).to.emit(oracle, 'MaxPoolDeviationSet')
      await oracle.finishSetup()
      await expect(oracle.setMaxPoolDeviation(2001)).to.be.revertedWith('AO: bad deviation')
      await expect(oracle.setMaxPoolDeviation(2000)).to.emit(oracle, 'ChangeQueued')
      expect(await oracle.maxPoolDeviationBps()).to.eq(400n)
      await expect(oracle.setMaxPoolDeviation(2000)).to.be.revertedWith('AO: change waiting')
      await time.increase(2 * 86_400)
      await expect(oracle.setMaxPoolDeviation(300)).to.emit(oracle, 'MaxPoolDeviationSet').withArgs(300)
      // Back up to the limit approved before, at once; nothing above it.
      await expect(oracle.setMaxPoolDeviation(400)).to.emit(oracle, 'MaxPoolDeviationSet').withArgs(400)
      // Applying a limit voided the higher one that was ready.
      await expect(oracle.setMaxPoolDeviation(2000)).to.emit(oracle, 'ChangeQueued')
      await time.increase(2 * 86_400)
      await expect(oracle.setMaxPoolDeviation(2000)).to.emit(oracle, 'MaxPoolDeviationSet').withArgs(2000)
    })

    it('a queued change can be cancelled, and lapses when it is not carried out', async () => {
      const { oracle, other, weth, ethFeed } = await loadFixture(fx)
      const change = () => oracle.setToken(weth, 18, ethFeed.target, 2 * HOUR, ethers.ZeroAddress, 0, 0)
      const receipt = await (await change()).wait()
      const id = receipt.logs[0].args.id
      await expect(oracle.connect(other).cancelChange(id)).to.be.revertedWith('AO: not owner')
      await expect(oracle.cancelChange(id)).to.emit(oracle, 'ChangeCancelled').withArgs(id)
      await expect(oracle.cancelChange(id)).to.be.revertedWith('AO: not queued')
      await time.increase(3 * 86_400)
      await expect(change()).to.emit(oracle, 'ChangeQueued')
      await time.increase(9 * 86_400 + 60)
      await expect(change()).to.emit(oracle, 'ChangeQueued')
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

    it('removes a token after the delay, and adding it back waits too', async () => {
      const { oracle, weth, usdc, stranger, ethFeed, usdcFeed } = await loadFixture(fx)
      await oracle.removeToken(weth)
      expect((await oracle.tokens(weth)).feed).to.eq(ethFeed.target)
      await time.increase(2 * 86_400)
      await expect(oracle.removeToken(weth)).to.emit(oracle, 'TokenRemoved').withArgs(weth)
      await usdcFeed.set(usd8(1))
      await expect(oracle.getAmountOut(usdc, weth, E18)).to.be.revertedWith('AO: no feed')
      await ethFeed.set(usd8(1500))
      await expect(oracle.setToken(weth, 18, ethFeed.target, HOUR, ethers.ZeroAddress, 0, 0)).to.emit(oracle, 'ChangeQueued')
      expect((await oracle.tokens(weth)).feed).to.eq(ethers.ZeroAddress)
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
      await mm.takeLoan(0, E18, 0, E18, await mm.orderTerms(0))
      expect(await mm.subjectToLiquidation(0)).to.eq(false)
      await pump(expandTo18Decimals(1000))
      await expect(mm.takeLoan(0, E18, 0, E18, await mm.orderTerms(0))).to.be.revertedWith('AO: pool price off')
    })

    describe('margin module on the anchored oracle', () => {
      const ONE = E18
      const DEBT = 10n * ONE

      // Loan 0: 10 base borrowed against 4 collateral, all of it swapped into about 13.9 collateral.
      async function leveraged() {
        const c = await withOrder()
        const [, other] = await ethers.getSigners()
        await c.mm.takeLoan(0, DEBT, 0, 4n * ONE, await c.mm.orderTerms(0))
        await c.mm.marginSwap(0, 0, 0, 1, DEBT, c.collat.target, FeeAmount.MEDIUM, 0, 0)
        const [, holding] = await c.mm.getPositionBalances(0)
        await c.base.transfer(other.address, expandTo18Decimals(1000))
        await c.base.connect(other).approve(c.mm.target, ethers.MaxUint256)
        // Sell collateral into the pool and hold its price down for a window.
        const dump = async (amount: bigint) => {
          await c.collat.approve(c.router.target, ethers.MaxUint256)
          await c.router.exactInputSingle({
            tokenIn: c.collat.target, tokenOut: c.base.target, fee: FeeAmount.MEDIUM, recipient: c.wallet.address,
            deadline: BigInt((await time.latest()) + HOUR), amountIn: amount, amountOutMinimum: 0, sqrtPriceLimitX96: 0, prefer223Out: false,
          })
          await time.increase(WINDOW + 60)
        }
        const price = (n: number) => c.feeds.collat.set(usd8(n))
        return { ...c, other, holding, dump, price }
      }
      const frozen = async (c: any, n: number, by: any) => {
        await c.price(n)
        await c.mm.connect(by).liquidate(0, by.address)
        await time.increase(2)
      }

      it('refuses an oracle without a liquidation price', async () => {
        const { factory, router, poolOracle } = await loadFixture(real)
        const MM = await ethers.getContractFactory('MarginModule')
        await expect(MM.deploy(factory.target, router.target, poolOracle.target)).to.be.reverted
      })

      it('values an open position at the feeds, whatever the pool does', async () => {
        const c = await loadFixture(leveraged)
        const before = (await c.mm.getPositionStatus(0)).actual_balance
        expect(before).to.eq(c.holding)
        await c.dump(expandTo18Decimals(300))
        expect(await c.poolOracle.getAmountOut(c.base.target, c.collat.target, ONE)).to.be.lt(ONE * 7n / 10n)
        expect((await c.mm.getPositionStatus(0)).actual_balance).to.eq(before)
        await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.be.revertedWith('MM23')
      })

      it('a pool held low blocks the pool sale but not a purchase, and the lender is repaid in full', async () => {
        const c = await loadFixture(leveraged)
        await c.dump(expandTo18Decimals(300))
        await frozen(c, 0.77, c.other)
        await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.be.revertedWith('Too little received')
        await expect(c.mm.connect(c.other).liquidateStep(0, c.collat.target, ONE)).to.be.revertedWith('Too little received')

        const paidBefore = await c.base.balanceOf(c.other.address)
        const gotBefore = await c.collat.balanceOf(c.other.address)
        // In two parts.
        await c.mm.connect(c.other).liquidateBuy(0, c.collat.target, 5n * ONE)
        expect(paidBefore - (await c.base.balanceOf(c.other.address))).to.eq(5n * ONE * 77n / 100n * 97n / 100n + 1n)
        await c.mm.connect(c.other).liquidateBuy(0, c.collat.target, c.holding - 5n * ONE)
        expect((await c.collat.balanceOf(c.other.address)) - gotBefore).to.eq(c.holding)
        expect(await c.mm.getPositionAssets(0)).to.deep.eq([c.base.target])

        const orderBefore = (await c.mm.orders(0)).balance
        await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.emit(c.mm, 'Liquidation')
        expect((await c.mm.orders(0)).balance - orderBefore).to.be.gte(DEBT)
        expect(await c.mm.orderShortfall(0)).to.eq(0n)
        // The module holds exactly what it owes: the order's balance and the borrower's remainder.
        const [left] = await c.mm.getPositionBalances(0)
        expect(left).to.be.gt(0n)
        expect(await c.base.balanceOf(c.mm.target)).to.eq((await c.mm.orders(0)).balance + left)
        expect(await c.collat.balanceOf(c.mm.target)).to.eq(0n)
        await c.mm.positionWithdraw(0, c.base.target)
      })

      it('buys only what the position holds, and only while it is frozen and liquidatable', async () => {
        const c = await loadFixture(leveraged)
        const buy = (who: any, asset: any, amount: bigint) => c.mm.connect(who).liquidateBuy(0, asset.target, amount)
        await expect(buy(c.other, c.collat, ONE)).to.be.revertedWith('MM26')
        await frozen(c, 0.77, c.other)
        await time.increase(HOUR)
        await expect(buy(c.other, c.collat, ONE)).to.be.revertedWith('MM26')
        await c.mm.connect(c.other).liquidate(0, c.other.address)
        await time.increase(2)
        await expect(buy(c.other, c.base, ONE)).to.be.revertedWith('MM25')
        await expect(buy(c.other, c.collat, 0n)).to.be.reverted
        await c.base.connect(c.other).approve(c.mm.target, 0)
        await expect(buy(c.other, c.collat, ONE)).to.be.reverted
        await c.price(1)
        await expect(buy(c.other, c.collat, ONE)).to.be.revertedWith('MM23')
      })

      it('charges at least one unit for any amount', async () => {
        const c = await loadFixture(leveraged)
        await frozen(c, 0.77, c.other)
        const before = await c.base.balanceOf(c.other.address)
        await c.mm.connect(c.other).liquidateBuy(0, c.collat.target, 1n)
        expect(before - (await c.base.balanceOf(c.other.address))).to.eq(1n)
      })

      it('keeps the lender\'s window: under water, or when the discount itself leaves the lender short', async () => {
        const c = await loadFixture(leveraged)
        await frozen(c, 0.7, c.other)
        await expect(c.mm.connect(c.other).liquidateBuy(0, c.collat.target, ONE)).to.be.revertedWith('MM38')
        await c.mm.liquidateBuy(0, c.collat.target, ONE) // wallet is the lender
        // Worth just more than the debt, so a full purchase at the discount would not cover it.
        const d = await loadFixture(leveraged)
        await frozen(d, 0.73, d.other)
        const { expected_balance, actual_balance } = await d.mm.getPositionStatus(0)
        expect(actual_balance).to.be.gt(expected_balance)
        await expect(d.mm.connect(d.other).liquidateBuy(0, d.collat.target, d.holding)).to.be.revertedWith('MM38')
        await d.mm.connect(d.other).liquidateBuy(0, d.collat.target, ONE)
      })

      it('closes without any price once the base asset covers the debt, and not before', async () => {
        const c = await loadFixture(leveraged)
        await c.feeds.collat.setBroken(true)
        await expect(c.mm.positionClose(0, true)).to.be.revertedWith('AO: no working source')
        await c.mm.positionDeposit(0, c.base.target, 0, 11n * ONE)
        const before = await c.collat.balanceOf(c.wallet.address)
        await expect(c.mm.positionClose(0, true)).to.emit(c.mm, 'PositionClosed')
        expect((await c.collat.balanceOf(c.wallet.address)) - before).to.eq(c.holding)
        expect((await c.mm.orders(0)).balance).to.be.gte(expandTo18Decimals(100))
      })

      it('while the pool is off, an owner can swap everything back to the base asset, or part of it at a fair price', async () => {
        const c = await loadFixture(leveraged)
        await c.mm.takeLoan(0, DEBT, 0, 4n * ONE, await c.mm.orderTerms(0))
        await c.dump(expandTo18Decimals(60))
        const swap = (id: number, from: number, amount: bigint) =>
          c.mm.marginSwap(id, from, from, 1 - from, amount, from ? c.base.target : c.collat.target, FeeAmount.MEDIUM, 0, 0)
        await expect(c.mm.takeLoan(0, ONE, 0, ONE, await c.mm.orderTerms(0))).to.be.revertedWith('AO: pool price off')
        // The loan's money cannot go into a token at a price the strict check refuses.
        await expect(swap(1, 0, ONE)).to.be.revertedWith('AO: pool price off')
        await expect(swap(0, 1, 5n * ONE)).to.be.revertedWith('AO: pool price off')
        await swap(0, 1, c.holding)
        expect(await c.mm.getPositionAssets(0)).to.deep.eq([c.base.target])
        // Nor can such a token be added to hold up the position's value.
        await expect(c.mm.positionDeposit(1, c.collat.target, 1, ONE)).to.be.revertedWith('AO: pool price off')
        await c.mm.positionDeposit(1, c.base.target, 0, ONE)
        // The pool now pays more than the market, so a part can be sold although the strict check still refuses.
        await c.price(0.75)
        await expect(c.oracle.getAmountOut(c.base.target, c.collat.target, ONE)).to.be.revertedWith('AO: pool price off')
        await swap(1, 1, ONE)
      })

      it('a borrower cannot keep others out by freezing its own position, or by adding dust', async () => {
        const c = await loadFixture(leveraged)
        await c.price(0.77)
        await c.mm.liquidate(0, c.wallet.address) // the borrower
        await time.increase(2)
        await expect(c.mm.positionDeposit(0, c.collat.target, 1, 1n)).to.be.revertedWith('AO: pool price off')
        await c.mm.connect(c.other).liquidateBuy(0, c.collat.target, c.holding - 1n) // leaves one unit
        await expect(c.mm.connect(c.other).liquidate(0, c.other.address)).to.be.reverted // sells for nothing
        const call = (fn: string, args: any[]) => c.mm.interface.encodeFunctionData(fn, args)
        await expect(c.mm.connect(c.other).multicall([
          call('liquidateBuy', [0, c.collat.target, ethers.MaxUint256]),
          call('liquidate', [0, c.other.address]),
        ])).to.emit(c.mm, 'Liquidation')
      })

      it('a borrower cannot close under a freeze to take the reward from the liquidator', async () => {
        const c = await loadFixture(leveraged)
        await frozen(c, 0.77, c.other)
        await c.mm.connect(c.other).liquidateBuy(0, c.collat.target, 135n * ONE / 10n)
        const [baseHeld] = await c.mm.getPositionBalances(0)
        expect(baseHeld).to.be.gt((await c.mm.getPositionStatus(0)).expected_balance)
        await expect(c.mm.positionClose(0, false)).to.be.revertedWith('MM30')
      })

      it('the lender can recover an expired, healthy loan while the pool is low', async () => {
        const c = await loadFixture(leveraged)
        const [, , third] = await ethers.getSigners()
        // `third` borrows, so that the lender (wallet) is not the borrower.
        await c.collat.transfer(third.address, 4n * ONE)
        await c.base.transfer(third.address, ONE)
        for (const t of [c.base, c.collat]) await t.connect(third).approve(c.mm.target, ethers.MaxUint256)
        await c.mm.connect(third).takeLoan(0, DEBT, 0, 4n * ONE, await c.mm.orderTerms(0))
        await c.mm.connect(third).marginSwap(1, 0, 0, 1, DEBT, c.collat.target, FeeAmount.MEDIUM, 0, 0)
        await c.dump(expandTo18Decimals(300))
        const buy = (by: any) => c.mm.connect(by).liquidateBuy(1, c.collat.target, 11n * ONE)
        await expect(buy(c.wallet)).to.be.revertedWith('MM26')
        await time.increase(30 * DAY)
        for (const f of [c.feeds.base, c.feeds.collat]) await f.set(usd8(1))
        await expect(c.mm.positionClose(1, false)).to.be.revertedWith('Too little received')
        await expect(buy(c.other)).to.be.revertedWith('MM26')
        const snapshot = await takeSnapshot()
        await buy(c.wallet)
        // Undo that purchase: the lender buys and closes in one transaction, as interest runs on.
        await snapshot.restore()
        const call = (fn: string, args: any[]) => c.mm.interface.encodeFunctionData(fn, args)
        const [, before] = await c.mm.getPositionBalances(1)
        await expect(c.mm.multicall([
          call('liquidateBuy', [1, c.collat.target, ethers.MaxUint256]),
          call('positionClose', [1, false]),
        ])).to.emit(c.mm, 'PositionClosed')
        // Only what the debt needed was bought (a little over 10 base at 97%); the borrower keeps the rest.
        const [, after] = await c.mm.getPositionBalances(1)
        expect(before - after).to.be.within(102n * ONE / 10n, 108n * ONE / 10n)
        await c.mm.connect(third).positionWithdraw(1, c.collat.target)
      })

      it('a lapsed freeze does not stop a covered position from closing without a price', async () => {
        const c = await loadFixture(leveraged)
        await frozen(c, 0.77, c.other)
        await c.mm.positionDeposit(0, c.base.target, 0, 11n * ONE)
        await c.feeds.collat.setBroken(true)
        await expect(c.mm.positionClose(0, false)).to.be.reverted
        await time.increase(HOUR + 1)
        await expect(c.mm.positionClose(0, false)).to.emit(c.mm, 'PositionClosed')
      })

      it('during a live freeze the lender can buy everything from an expired loan and finish', async () => {
        const c = await loadFixture(leveraged)
        const [, , third] = await ethers.getSigners()
        await time.increase(30 * DAY)
        await c.feeds.base.set(usd8(1))
        await c.dump(expandTo18Decimals(300))
        await c.feeds.base.set(usd8(1))
        await frozen(c, 0.77, c.other)
        const call = (fn: string, args: any[]) => c.mm.interface.encodeFunctionData(fn, args)
        await expect(c.mm.multicall([
          call('liquidateBuy', [0, c.collat.target, ethers.MaxUint256]),
          call('liquidate', [0, third.address]),
        ])).to.emit(c.mm, 'Liquidation')
        expect((await c.mm.orders(0)).balance).to.be.gte(expandTo18Decimals(100))
      })

      it('if an expired loan recovers during a freeze, the lender lifts it, buys and closes in one call', async () => {
        const c = await loadFixture(leveraged)
        await time.increase(30 * DAY)
        await c.dump(expandTo18Decimals(300))
        await c.feeds.base.set(usd8(1))
        await frozen(c, 0.77, c.other)
        await c.price(1)
        const call = (fn: string, args: any[]) => c.mm.interface.encodeFunctionData(fn, args)
        const buyAndClose = [call('liquidateBuy', [0, c.collat.target, ethers.MaxUint256]), call('positionClose', [0, false])]
        await expect(c.mm.multicall(buyAndClose)).to.be.revertedWith('MM23')
        await expect(c.mm.multicall([call('unfreeze', [0]), ...buyAndClose])).to.emit(c.mm, 'PositionClosed')
      })

      it('a holding taken off the token list can no longer be bought, but can still be sold, by the owner and to close', async () => {
        const c = await loadFixture(withOrder)
        const listing: any = await deploy('TestTokenList')
        await listing.set(c.collat.target, true)
        await c.mm.addTokenlist([listing.target], true)
        await c.mm.createOrder({
          whitelistId: ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['bool', 'address[]'], [true, [listing.target]])),
          interestRate: 10n, duration: BigInt(30 * DAY), minLoan: 1n,
          liquidationRewardAmount: E18 / 1000n, liquidationRewardAsset: c.base.target, asset: c.base.target,
          deadline: BigInt((await time.latest()) + 365 * DAY), currencyLimit: 5n, leverage: 5n,
          oracle: c.oracle.target, collateral: [c.base.target],
        })
        await c.mm.setOrderStatus(1, true)
        await c.mm.orderDepositToken(1, expandTo18Decimals(100))
        await c.mm.takeLoan(1, DEBT, 0, 4n * ONE, await c.mm.orderTerms(1))
        const swap = (amount: bigint) => c.mm.marginSwap(0, 0, 0, 0, amount, c.collat.target, FeeAmount.MEDIUM, 0, 0)
        await swap(DEBT)
        await listing.set(c.collat.target, false)
        await expect(swap(ONE)).to.be.reverted
        await c.mm.marginSwap(0, 1, 0, 0, ONE, c.base.target, FeeAmount.MEDIUM, 0, 0)
        // Nor can a list that stops answering keep the owner from reducing risk.
        await listing.setBroken(true)
        await expect(swap(ONE)).to.be.revertedWith('broken list')
        await c.mm.marginSwap(0, 1, 0, 0, ONE, c.base.target, FeeAmount.MEDIUM, 0, 0)
        await c.mm.positionDeposit(0, c.base.target, 0, ONE)
        await expect(c.mm.positionClose(0, false)).to.emit(c.mm, 'PositionClosed')
      })

      it('a base top-up works without a price, also after the position was seen under water', async () => {
        const c = await loadFixture(leveraged)
        await frozen(c, 0.7, c.other)
        expect(await c.mm.positionUnderwaterSince(0)).to.be.gt(0n)
        await c.feeds.collat.setBroken(true)
        await c.mm.positionDeposit(0, c.base.target, 0, 11n * ONE)
        expect(await c.mm.positionUnderwaterSince(0)).to.eq(0n)
      })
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

  it('prices a token far below one cent without rounding it away', async () => {
    const { weth, pool } = await pair(true)
    const source = await deploy('UniswapV3TwapSource', pool.target, weth.target, WINDOW, L / 2n)
    for (const price of [0.0000129, 0.0000005]) {
      await pool.set(Math.round(Math.log(price * 1e6 / 1e18) / Math.log(1.0001)), L, 2 * WINDOW)
      expect(Number((await source.priceUsd(weth.target))[0]) / 1e18).to.be.closeTo(price, price / 5000)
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
    await expect(F.deploy(pool.target, weth.target, 2 * HOUR + 1, 1n)).to.be.revertedWith('TS: bad window')
    await expect(F.deploy(pool.target, weth.target, WINDOW, 0n)).to.be.revertedWith('TS: no liquidity floor')
    await expect(F.deploy(pool.target, other.target, WINDOW, 1n)).to.be.revertedWith('TS: token not in pool')
    const odd = await deploy('MockDecimalsToken', 25)
    const oddPool = await deploy('MockObservedPool', odd.target, weth.target)
    await expect(F.deploy(oddPool.target, odd.target, WINDOW, 1n)).to.be.revertedWith('TS: bad decimals')
  })
})
