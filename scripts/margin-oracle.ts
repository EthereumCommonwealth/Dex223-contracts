/**
 * What the margin module's price oracle is set up with, per chain, and the checks around it. Used by
 * deploy-v3.ts (a whole new stack) and deploy-margin.ts (oracle and module on an existing factory).
 *
 * AnchoredOracle prices a token from its Chainlink feed. A strict price (new loans, swaps into a token) also needs
 * the second source, where one is set, and Dex223's own pool to agree. A token without a feed has no price, so it
 * can be neither collateral nor a loan asset against another token: D223, RED and TOT1 are missing here for that
 * reason.
 *
 * Before adding a token: its feed's heartbeat goes into feedMaxAge with some slack, and its aggregator must not
 * stop at a minimum or maximum answer near the price (checkMarginOracleConfig refuses one within ten times, unless
 * the maximum is the one written down in knownMaxAnswer). Chainlink's mainnet USDC and USDT feeds never answer more
 * than $1.05. A fall is reported in full. While one trades above $1.05, a debt in it counts for too little.
 */
import { ethers } from 'ethers'

export const POOL_TWAP_WINDOW = 1800 // Dex223Oracle: seconds of Dex223 pool history a price is averaged over

export type OracleToken = {
  symbol: string
  token: string // the ERC-20 address; the ERC-223 version follows through the converter
  decimals: number
  feed: string // Chainlink TOKEN / USD
  feedName: string // what the feed calls itself: guards against a wrong address
  feedMaxAge: number // heartbeat plus slack, seconds
  knownMaxAnswer?: bigint // the aggregator's maximum, in the feed's units, where it is accepted although it is near
  second?: { maxAge: number; maxDeviationBps: number } // set only for the token of the chain's twapSource
}

export type MarginOracleConfig = {
  liquidationGrace: number // seconds a feed must be down before the second source prices liquidations
  maxPoolDeviationBps: number // largest accepted gap between Dex223's pool and the feeds, for a strict price
  /// A deep Uniswap V3 pool of `token` against a dollar stablecoin (UniswapV3TwapSource).
  twapSource?: { pool: string; token: string; window: number; minLiquidity: bigint }
  tokens: OracleToken[]
}

const HOURLY = 3600 + 900
const DAILY = 86400 + 3600

const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'

const CONFIGS: Record<string, MarginOracleConfig> = {
  // Ethereum mainnet
  '1': {
    liquidationGrace: 1800,
    maxPoolDeviationBps: 300,
    // Uniswap V3 WETH/USDC 0.05%. Its mean liquidity over 30 minutes was 1.7e18 on 2026-12-24; the floor is about
    // 12% of that.
    twapSource: { pool: '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640', token: WETH, window: 1800, minLiquidity: 2n * 10n ** 17n },
    tokens: [
      { symbol: 'WETH', token: WETH, decimals: 18, feed: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419', feedName: 'ETH / USD', feedMaxAge: HOURLY, second: { maxAge: 600, maxDeviationBps: 300 } },
      { symbol: 'USDC', token: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6, feed: '0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6', feedName: 'USDC / USD', feedMaxAge: DAILY, knownMaxAnswer: 105_000_000n },
      { symbol: 'USDT', token: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6, feed: '0x3E7d1eAB13ad0104d2750B8863b489D65364e32D', feedName: 'USDT / USD', feedMaxAge: DAILY, knownMaxAnswer: 105_000_000n },
    ],
  },
  // Sepolia: the app's test tokens. There is no usable second source, so it runs on Chainlink and the pool check.
  '11155111': {
    liquidationGrace: 1800,
    maxPoolDeviationBps: 300,
    tokens: [
      { symbol: 'WETH', token: '0xb16F35c0Ae2912430DAc15764477E179D9B9EbEa', decimals: 18, feed: '0x694AA1769357215DE4FAC081bf1f309aDC325306', feedName: 'ETH / USD', feedMaxAge: HOURLY },
      { symbol: 'USDC', token: '0xFC86A38E97F63852B49b61d44Eee4f937251ae1A', decimals: 6, feed: '0xA2F78ab2355fe2f984D808B5CeE7FD0A93D5270E', feedName: 'USDC / USD', feedMaxAge: DAILY },
      // Sepolia has no USDT feed. The test USDT stands for a dollar, so it takes the USDC feed.
      { symbol: 'USDT', token: '0xB8e96EB2A094e889AaCC9491fa0538F28517CC33', decimals: 6, feed: '0xA2F78ab2355fe2f984D808B5CeE7FD0A93D5270E', feedName: 'USDC / USD', feedMaxAge: DAILY },
    ],
  },
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const fail = (msg: string): never => { throw new Error(msg) }

export function marginOracleConfig(chainId: bigint): MarginOracleConfig {
  const c = CONFIGS[chainId.toString()] ?? fail(`no margin oracle settings for chain ${chainId} in scripts/margin-oracle.ts`)
  const w = c.twapSource
  // One push of the Uniswap pool must not be able to last through the grace period.
  if (w && w.window > c.liquidationGrace) fail('the second source\'s window is longer than liquidationGrace')
  for (const t of c.tokens) {
    if (!!t.second !== !!(w && eq(t.token, w.token))) fail(`${t.symbol}: \`second\` must be set for the token twapSource prices, and only for that one`)
  }
  return c
}

const FEED_ABI = [
  'function description() view returns (string)',
  'function decimals() view returns (uint8)',
  'function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)',
  'function aggregator() view returns (address)',
]
const AGGREGATOR_ABI = ['function minAnswer() view returns (int192)', 'function maxAnswer() view returns (int192)']
const UNI_POOL_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function observe(uint32[]) view returns (int56[], uint160[])',
]

/// Reads every source. Throws on settings that are wrong, and returns what is only off at the moment (a stale answer,
/// a price gap, thin liquidity).
async function readSources(provider: ethers.Provider, c: MarginOracleConfig): Promise<string[]> {
  const off: string[] = []
  const now = (await provider.getBlock('latest'))!.timestamp
  const prices: Record<string, number> = {}
  for (const t of c.tokens) {
    for (const [n, a] of [['token', t.token], ['feed', t.feed]]) {
      if ((await provider.getCode(a)) === '0x') fail(`${t.symbol}: no code at its ${n} ${a}`)
    }
    const decimals = Number(await new ethers.Contract(t.token, ['function decimals() view returns (uint8)'], provider).decimals())
    if (decimals !== t.decimals) fail(`${t.symbol} has ${decimals} decimals, the settings say ${t.decimals}`)
    const f = new ethers.Contract(t.feed, FEED_ABI, provider)
    const name = await f.description()
    if (name !== t.feedName) fail(`${t.symbol}: feed ${t.feed} is '${name}', expected '${t.feedName}'`)
    const [, answer, , updatedAt] = await f.latestRoundData()
    const age = now - Number(updatedAt)
    if (answer <= 0n) { off.push(`${t.symbol}: the feed answers ${answer}`); continue }
    if (age > t.feedMaxAge) off.push(`${t.symbol}: the feed's answer is ${age} s old, over the limit of ${t.feedMaxAge} s`)
    const aggregator = new ethers.Contract(await f.aggregator(), AGGREGATOR_ABI, provider)
    const min: bigint = await aggregator.minAnswer()
    const max: bigint = await aggregator.maxAnswer()
    if (min * 10n > answer || (max < answer * 10n && max !== t.knownMaxAnswer)) fail(`${t.symbol}: the feed stops at ${min} and ${max}, too close to its answer ${answer}`)
    prices[t.symbol] = Number(answer) / 10 ** Number(await f.decimals())
    console.log(`feed       ${t.symbol.padEnd(6)} $${prices[t.symbol]}  ${age} s old, limit ${t.feedMaxAge} s`)
  }

  const w = c.twapSource
  if (!w) return off
  const pool = new ethers.Contract(w.pool, UNI_POOL_ABI, provider)
  const t0: string = await pool.token0()
  const t1: string = await pool.token1()
  const priced = c.tokens.find((t) => eq(t.token, w.token))!
  if (!eq(t0, w.token) && !eq(t1, w.token)) fail(`the second source's pool ${w.pool} does not hold ${priced.symbol}`)
  const other = eq(t0, w.token) ? t1 : t0
  const stable = c.tokens.find((t) => eq(t.token, other)) ?? fail(`the second source's pool ${w.pool} is against ${other}, which has no feed here`)
  if (prices[stable.symbol] === undefined || prices[priced.symbol] === undefined) return off
  if (Math.abs(prices[stable.symbol] - 1) > 0.02) off.push(`${stable.symbol} is at $${prices[stable.symbol]}, so it cannot stand for a dollar in the second source`)
  const [ticks, secondsPerLiquidity]: [bigint[], bigint[]] = await pool.observe([w.window, 0])
  const tick = Number(ticks[1] - ticks[0]) / w.window
  const liquidity = (BigInt(w.window) << 128n) / (secondsPerLiquidity[1] - secondsPerLiquidity[0])
  if (liquidity < w.minLiquidity) off.push(`the second source's pool held ${liquidity} liquidity, under the floor of ${w.minLiquidity}`)
  const price = 1.0001 ** (eq(t0, w.token) ? tick : -tick) * 10 ** (priced.decimals - stable.decimals)
  const gapBps = (Math.abs(price - prices[priced.symbol]) / prices[priced.symbol]) * 10000
  const limit = priced.second!.maxDeviationBps
  if (gapBps > limit) off.push(`${priced.symbol}: the second source reads $${price}, ${gapBps.toFixed(0)} bps from the feed, over ${limit}`)
  console.log(`second     ${priced.symbol.padEnd(6)} $${price.toFixed(2)}  ${gapBps.toFixed(0)} bps from the feed, limit ${limit}; liquidity ${liquidity}, floor ${w.minLiquidity}`)
  return off
}

/// Refuses what AnchoredOracle would refuse later or cannot see.
export async function checkMarginOracleConfig(provider: ethers.Provider, c: MarginOracleConfig): Promise<void> {
  const off = await readSources(provider, c)
  if (off.length) fail(off.join('; '))
}

/// The same check at the start of a script that can be resumed. Once steps are on chain (`state` has a `done:` entry),
/// a price that is off only warns: it must not block the steps that do not use prices. Wrong settings always stop.
/// The scripts check again, as a hard stop, before the first setToken they send.
export async function preflightMarginOracle(provider: ethers.Provider, c: MarginOracleConfig, state: Record<string, string>): Promise<void> {
  const off = await readSources(provider, c)
  if (!off.length) return
  if (!Object.keys(state).some((k) => k.startsWith('done:'))) fail(off.join('; '))
  console.log(`WARN       ${off.join('; ')}. Tokens are not set on the oracle until this passes`)
}

/// A transaction an earlier run left in the mempool could still change what this run is about to read.
export async function assertNothingPending(provider: ethers.Provider, from: string): Promise<void> {
  const mined = await provider.getTransactionCount(from)
  const pending = await provider.getTransactionCount(from, 'pending')
  if (pending > mined) fail(`${from} has ${pending - mined} transaction(s) still pending. Run again once they are mined`)
}

const SENT = 'sent:marginOracle.setToken('

/// Recorded before a setToken is sent, so a token is known even if the run stops before the receipt.
export const recordSetToken = (state: Record<string, string>, t: OracleToken) => { state[`${SENT}${t.symbol}) ${t.token}`] = t.token }

/// Tokens an earlier run put on the oracle that the settings no longer name, by address. The oracle would keep
/// pricing them, and removing one takes two days. `state` is the script's deployment record.
export async function droppedTokens(state: Record<string, string>, c: MarginOracleConfig, oracle: any): Promise<string[]> {
  const out: string[] = []
  for (const [k, address] of Object.entries(state)) {
    if (!k.startsWith(SENT) || c.tokens.some((t) => eq(t.token, address))) continue
    if ((await oracle.tokens(address)).feed !== ethers.ZeroAddress) out.push(address)
  }
  return out
}

/// Run right before finishSetup.
export async function assertNoDroppedTokens(state: Record<string, string>, c: MarginOracleConfig, oracle: any): Promise<void> {
  const dropped = await droppedTokens(state, c, oracle)
  if (dropped.length) fail(`the oracle prices ${dropped.join(', ')}, which an earlier run set and scripts/margin-oracle.ts no longer names. Put it back, or take it off the oracle with removeToken (two days) first`)
}

/// RPC errors carry the request URL, and that can hold an API key.
export const errorText = (e: any): string => String(e?.message ?? e).replace(/(https?|wss?):\/\/[^\s"',)]+/g, '<url>')

export function twapSourceArgs(c: MarginOracleConfig): any[] {
  const w = c.twapSource ?? fail('this chain has no second source')
  return [w.pool, w.token, w.window, w.minLiquidity.toString()]
}

export const anchoredOracleArgs = (c: MarginOracleConfig, poolOracle: string, converter: string): any[] =>
  [poolOracle, converter, c.liquidationGrace, c.maxPoolDeviationBps]

export function setTokenArgs(t: OracleToken, twapSource?: string) {
  const second = t.second ? twapSource ?? fail(`${t.symbol}: the second source is not deployed`) : ethers.ZeroAddress
  return [t.token, t.decimals, t.feed, t.feedMaxAge, second, t.second?.maxAge ?? 0, t.second?.maxDeviationBps ?? 0] as const
}

export async function tokenIsSet(oracle: any, t: OracleToken, twapSource?: string): Promise<boolean> {
  const [token, decimals, feed, feedMaxAge, second, secondMaxAge, maxDeviationBps] = setTokenArgs(t, twapSource)
  const s = await oracle.tokens(token)
  return eq(s.token, token) && eq(s.feed, feed) && Number(s.tokenDecimals) === decimals && Number(s.feedMaxAge) === feedMaxAge
    && eq(s.second, second) && Number(s.secondMaxAge) === secondMaxAge && Number(s.maxDeviationBps) === maxDeviationBps
}

type Check = [string, () => Promise<boolean>]

/// Read back from chain after a deployment. `at` holds the addresses it produced.
export function marginOracleChecks(
  c: MarginOracleConfig, oracle: any, poolOracle: any, state: Record<string, string>,
  at: { factory: string; poolOracle: string; converter: string; twapSource?: string; owner: string },
): Check[] {
  const [first, ...others] = c.tokens
  const w = c.twapSource
  const twap = new ethers.Contract(at.twapSource ?? ethers.ZeroAddress, ['function pool() view returns (address)', 'function token() view returns (address)', 'function window() view returns (uint32)', 'function minLiquidity() view returns (uint128)'], oracle.runner) as any
  return [
    ...(w ? [['twapSource pool / token / window / floor', async () => eq(await twap.pool(), w.pool) && eq(await twap.token(), w.token) && Number(await twap.window()) === w.window && BigInt(await twap.minLiquidity()) === w.minLiquidity] as Check] : []),
    ['marginOracle prices no token outside the settings', async () => (await droppedTokens(state, c, oracle)).length === 0],
    ['poolOracle owner', async () => eq(await poolOracle.owner(), at.owner)],
    ['poolOracle factory / window', async () => eq(await poolOracle.factory(), at.factory) && Number(await poolOracle.twapWindow()) === POOL_TWAP_WINDOW],
    ['marginOracle poolOracle / converter', async () => eq(await oracle.poolOracle(), at.poolOracle) && eq(await oracle.converter(), at.converter)],
    ['marginOracle grace / pool limit', async () => Number(await oracle.liquidationGrace()) === c.liquidationGrace && Number(await oracle.maxPoolDeviationBps()) === c.maxPoolDeviationBps],
    ...c.tokens.map((t): Check => [`marginOracle token ${t.symbol}`, () => tokenIsSet(oracle, t, at.twapSource)]),
    ...others.map((t): Check => [`marginOracle prices ${first.symbol} in ${t.symbol}`, async () => (await oracle.getLiquidationAmountOut(t.token, first.token, 10n ** BigInt(first.decimals))) > 0n]),
    ['marginOracle setup finished', async () => await oracle.setupFinished()],
    ['marginOracle owner', async () => eq(await oracle.owner(), at.owner)],
  ]
}

/// What no script does: printed at the end of a deployment.
export const MARGIN_FOLLOW_UP = [
  'move BOTH oracles to their final owner: marginOracle and poolOracle each have transferOwnership(owner), then the owner calls acceptOwnership() on each. The pool oracle\'s owner can stop new loans at once (setMinLiquidity), without a delay',
  'run a keeper that calls marginOracle.poke(token) every 5 minutes while a feed is down. A gap of more than 15 minutes starts the wait for the second source over',
  `grow the observation ring of every pool the module will price (increaseObservationCardinalityNext) and wait ${POOL_TWAP_WINDOW} s`,
  'a loan needs a pool of the pair on this factory whose price is within the limit of the feeds',
]
