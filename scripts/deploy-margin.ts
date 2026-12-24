/**
 * Deploys margin trading on top of an existing factory and router: the pool oracle (Dex223Oracle, TWAP), a second
 * price source where the chain has one, the AnchoredOracle with its tokens set and its setup closed, and then the
 * MarginModule. Feeds and settings: scripts/margin-oracle.ts. A whole new stack is deploy-v3.ts, which includes
 * all of this.
 *
 * ALWAYS rehearse first, on a local anvil fork. The deployer is impersonated there, so no key is used, and the
 * record goes to deployments/<network>-margin-rehearsal.json (delete it to start over):
 *
 *   ~/.foundry/bin/anvil --fork-url <sepolia RPC> --chain-id 11155111 --port 8546
 *   SEPOLIA_RPC_URL=http://127.0.0.1:8546 npx hardhat run scripts/deploy-margin.ts --network sepolia
 *
 *   ~/.foundry/bin/anvil --fork-url <mainnet RPC> --chain-id 1 --port 8546
 *   npx hardhat run scripts/deploy-margin.ts --network fork
 *
 * Live (irreversible; the deployer's PRIVATE_KEY in the environment). Each chain has its own deployer, see DEPLOYER:
 *
 *   CONFIRM_DEPLOY=dex223-margin-sepolia npx hardhat run scripts/deploy-margin.ts --network sepolia
 *   CONFIRM_DEPLOY=dex223-margin-mainnet MAX_GWEI=2 npx hardhat run scripts/deploy-margin.ts --network mainnet
 *   STATE_FILE=deployments/<network>-margin.json npx hardhat run scripts/verify-etherscan.ts --network <network>
 *
 * deploy-v3.ts pins its addresses to the deployer's next nonces, on both chains. Running this script first uses
 * those nonces, and deploy-v3.ts then has to be pinned again.
 *
 * Options (environment):
 *   FACTORY, ROUTER      override the stack recorded in RECORD below
 *   KNOWN_POOL           any pool of the factory, used to prove the router derives this factory's pool
 *                        addresses (otherwise discovered from PoolCreated logs); SKIP_ROUTER_POOL_CHECK=1
 *                        to proceed when none is found (a factory without pools)
 *   STATE_FILE           override deployments/<network>-margin.json
 *   ALLOW_SEPOLIA_COLLISION=1
 *                        mainnet only: proceed even if a predicted address already holds a contract on
 *                        Sepolia (see the layout note in scripts/deploy-mainnet.ts)
 *
 * Resumable: every address and completed step is recorded after its transaction, in the shape
 * verify-etherscan.ts reads. The nonce of a deployment is recorded before it is sent, so a run that stopped in
 * between finds the contract instead of deploying it twice.
 */
import { ethers, network, artifacts } from 'hardhat'
import * as fs from 'fs'
import * as path from 'path'
import { mined } from './tx-wait'
import { declaredPoolHash } from './pool-hash'
import { MARGIN_FOLLOW_UP, POOL_TWAP_WINDOW, anchoredOracleArgs, assertNoDroppedTokens, assertNothingPending, checkMarginOracleConfig, errorText, marginOracleChecks, marginOracleConfig, preflightMarginOracle, recordSetToken, setTokenArgs, tokenIsSet, twapSourceArgs } from './margin-oracle'

const EIP170 = 24576
const SEPOLIA_RPC = process.env.SEPOLIA_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com'

// The mainnet deployer sends nothing on Sepolia: its contracts there would take addresses its mainnet deploys use.
const DEPLOYER: Record<string, string> = {
  '1': '0x9467a00F2DFBF392254133ff36c291c618dF6f54',
  '11155111': '0x1b305f986F8015DB6B42fFb4D231C77B3d5Af982',
}
const CONFIRM: Record<string, string> = { '1': 'dex223-margin-mainnet', '11155111': 'dex223-margin-sepolia' }
// The stack to build on. Mainnet is the relaunch stack: earlier mainnet stacks predate the October 2026 fixes.
const RECORD: Record<string, string> = { '1': 'mainnet-v3.json', '11155111': 'sepolia-v6.json' }

const FQN = {
  poolOracle: 'contracts/dex-core/Dex223Oracle.sol:Oracle',
  twapSource: 'contracts/dex-core/UniswapV3TwapSource.sol:UniswapV3TwapSource',
  marginOracle: 'contracts/dex-core/Dex223AnchoredOracle.sol:AnchoredOracle',
  marginModule: 'contracts/dex-core/Dex223MarginModule.sol:MarginModule',
}
type Key = keyof typeof FQN
type State = Record<string, string>
type Step =
  | { kind: 'deploy'; key: Key; args: () => any[] }
  | { kind: 'call'; key: string; send: () => Promise<any>; done: () => Promise<boolean> }

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const fail = (msg: string): never => { throw new Error(msg) }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

let stateFile = ''
let state: State = {}
const save = () => {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true })
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))
}

async function eventually<T>(label: string, fn: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  let last: T | undefined
  for (let i = 0; i < 30; i++) {
    try { last = await fn(); if (ok(last)) return last } catch { /* retry */ }
    await sleep(2000)
  }
  return fail(`${label}: condition never held (last value ${String(last)})`)
}

async function chainAndMode() {
  if (!['sepolia', 'mainnet', 'fork'].includes(network.name)) fail(`refusing to run on '${network.name}': use --network sepolia, fork or mainnet`)
  const chainId = (await ethers.provider.getNetwork()).chainId
  const id = chainId.toString()
  if (!DEPLOYER[id] || (network.name === 'sepolia') !== (id === '11155111')) fail(`chainId ${id} is not what '${network.name}' should be`)
  const client: string = await ethers.provider.send('web3_clientVersion', [])
  const rehearsal = /anvil/i.test(client)
  if (network.name === 'fork' && !rehearsal) fail(`the fork network must be a local anvil fork, got '${client}'`)
  if (!rehearsal && process.env.CONFIRM_DEPLOY !== CONFIRM[id]) {
    fail(`this deploys to chain ${id} and cannot be undone. Rehearse on an anvil fork first, then re-run with CONFIRM_DEPLOY=${CONFIRM[id]}`)
  }
  return { chainId, id, rehearsal }
}

function stack(id: string) {
  const file = path.join(process.cwd(), 'deployments', RECORD[id])
  const rec: State = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
  const pick = (name: string, v?: string) => ethers.getAddress(process.env[name] || v || fail(`no ${name}: ${file} does not record one, and ${name} is not set`))
  return { factory: pick('FACTORY', rec.factory), router: pick('ROUTER', rec.router) }
}

/// Checks the stack and returns the factory's converter, which the oracle uses to match ERC-223 versions.
async function preflight(factory: string, router: string): Promise<string> {
  for (const [n, a] of [['factory', factory], ['router', router]]) {
    if ((await ethers.provider.getCode(a)) === '0x') fail(`no code at ${n} ${a}`)
  }
  // The module swaps through the router and prices through the factory's pools: they must agree.
  const r: any = await ethers.getContractAt('contracts/dex-periphery/SwapRouter.sol:ERC223SwapRouter', router)
  const routerFactory: string = await r.factory()
  if (!eq(routerFactory, factory)) fail(`router ${router} belongs to factory ${routerFactory}, not ${factory}`)
  await checkRouterDerivesPools(factory, router)
  const f: any = await ethers.getContractAt('contracts/dex-core/Dex223Factory.sol:Dex223Factory', factory)
  const converter: string = await f.converter()
  if ((await ethers.provider.getCode(converter)) === '0x') fail(`no code at the factory's converter ${converter}`)
  for (const fqn of Object.values(FQN)) {
    const size = ((await artifacts.readArtifact(fqn)).deployedBytecode.length - 2) / 2
    if (size > EIP170) fail(`${fqn} is ${size} bytes, over the EIP-170 limit of ${EIP170}`)
    console.log(`size       ${fqn.split(':')[1].padEnd(20)} ${size} bytes (${EIP170 - size} under the limit)`)
  }
  return converter
}

/// A router only reports its factory. This repo's SwapRouter (and mainnet's) resolves pools with CREATE2
/// from its own compiled POOL_INIT_CODE_HASH; if that constant does not match the pools this factory
/// creates, every swap reverts (it calls a non-contract address), and with it every ERC-20 margin swap
/// and liquidation. Sepolia's 0x1f61…a4dd router fails exactly this way against factory 0x5D63….
/// Older routers (Sepolia 0x9950…) ask the factory with getPool() instead and cannot be wrong.
/// The hash is a 32-byte constant in the bytecode, so test every 32-byte window against one real pool.
async function checkRouterDerivesPools(factory: string, router: string) {
  const code = (await ethers.provider.getCode(router)).slice(2)
  const usesGetPool = code.includes(ethers.id('getPool(address,address,uint24)').slice(2, 10))
  const { pool, why } = await findOnePool(factory)
  if (!pool) {
    if (usesGetPool) { console.log('router     resolves pools through factory.getPool()'); return }
    if (process.env.SKIP_ROUTER_POOL_CHECK === '1') {
      // With no pool to compare, at least hold the router to the pool bytecode of this checkout.
      if (!code.toLowerCase().includes(declaredPoolHash().slice(2).toLowerCase())) fail(`router ${router} does not carry this checkout's POOL_INIT_CODE_HASH ${declaredPoolHash()}. Set KNOWN_POOL=0x... to check it against a real pool`)
      console.log(`router     WARN pool-address derivation not checked: ${why} (SKIP_ROUTER_POOL_CHECK=1)`); return
    }
    return fail(`the router's pool-address derivation cannot be checked: ${why}. Set KNOWN_POOL=0x... (any pool of ${factory}), or SKIP_ROUTER_POOL_CHECK=1 if it has none`)
  }
  const p = new ethers.Contract(pool, ['function token0() view returns (address,address)', 'function token1() view returns (address,address)', 'function fee() view returns (uint24)'], ethers.provider)
  const [t0] = await p.token0(); const [t1] = await p.token1(); const fee = await p.fee()
  const salt = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'address', 'uint24'], [t0, t1, fee]))
  for (let i = 0; i + 64 <= code.length; i += 2) {
    const h = '0x' + code.slice(i, i + 64)
    if (eq(ethers.getCreate2Address(factory, salt, h), pool)) { console.log(`router     derives ${factory}'s pools (init code hash ${h})`); return }
  }
  if (usesGetPool) { console.log(`router     resolves pools through factory.getPool() (checked against ${pool})`); return }
  fail(`router ${router} cannot derive pool ${pool} of factory ${factory}: its POOL_INIT_CODE_HASH belongs to a different pool bytecode. Use a router built for this factory.`)
}

async function findOnePool(factory: string): Promise<{ pool?: string; why?: string }> {
  if (process.env.KNOWN_POOL) return { pool: ethers.getAddress(process.env.KNOWN_POOL) }
  const f = new ethers.Contract(factory, ['event PoolCreated(address indexed token0_erc20, address indexed token1_erc20, address token0_erc223, address token1_erc223, uint24 indexed fee, int24 tickSpacing, address pool)'], ethers.provider)
  const latest = await ethers.provider.getBlockNumber()
  const CHUNK = 45_000
  let unread = 0
  for (let to = latest, n = 0; to > 0 && n < 100; to -= CHUNK, n++) {
    const from = Math.max(0, to - CHUNK + 1)
    let logs: any[] | undefined
    for (let i = 0; i < 3 && !logs; i++) {
      try { logs = await f.queryFilter(f.filters.PoolCreated(), from, to) } catch { await sleep(1000) }
    }
    if (!logs) { if (++unread === 5) break; continue }
    if (logs.length) return { pool: logs[logs.length - 1].args.pool as string }
  }
  return { why: unread ? 'the RPC did not answer some of the log queries' : 'the factory has no pool' }
}

/// Adds a 20% margin to every gas estimate. Only gas actually used is paid for.
function applyGasMargin(provider: any) {
  const raw = provider.estimateGas.bind(provider)
  provider.estimateGas = async (tx: any) => ((await raw(tx)) * 120n) / 100n
}

/// In a rehearsal anvil impersonates the deployer, over its own connection: Hardhat refuses to send from an
/// address its network config does not manage (HH103).
async function signer(deployer: string, rehearsal: boolean): Promise<any> {
  if (rehearsal) {
    const p = new ethers.JsonRpcProvider((network.config as any).url)
    applyGasMargin(p)
    await p.send('anvil_impersonateAccount', [deployer])
    await p.send('anvil_setBalance', [deployer, '0x56BC75E2D63100000'])
    return p.getSigner(deployer)
  }
  const [s] = await ethers.getSigners()
  if (!s) fail('no signer: set PRIVATE_KEY')
  if (!eq(await s.getAddress(), deployer)) fail(`PRIVATE_KEY is for ${await s.getAddress()}, expected deployer ${deployer}`)
  return s
}

/// deploy-mainnet.ts keeps every mainnet address either byte-identical to Sepolia or empty there, so a
/// mainnet address never resolves to an unrelated Sepolia contract. Hold the margin contracts to that.
async function checkSepoliaLayout(from: string, nonces: bigint[]) {
  if (process.env.ALLOW_SEPOLIA_COLLISION === '1') return
  const sepolia = new ethers.JsonRpcProvider(SEPOLIA_RPC)
  for (const nonce of nonces) {
    const a = ethers.getCreateAddress({ from, nonce })
    if ((await sepolia.getCode(a)) !== '0x') fail(`nonce ${nonce} would deploy to ${a}, which holds a contract on Sepolia. Burn the nonce first or set ALLOW_SEPOLIA_COLLISION=1.`)
  }
}

async function runDeploy(s: any, from: string, key: Key, args: any[], confirmations: number, mainnet: boolean) {
  const json = JSON.stringify(args)
  if (state[`done:${key}`]) {
    if ((await ethers.provider.getCode(state[key])) === '0x') fail(`${key} is recorded at ${state[key]} but there is no code there; remove its entries from ${stateFile} to redeploy`)
    if (state[`args:${key}`] !== json) fail(`${key} at ${state[key]} was deployed with ${state[`args:${key}`]}, not ${json}. To deploy again, start a new ${stateFile}`)
    console.log(`  skip  ${key} already at ${state[key]}`)
    return
  }
  const nonce = await ethers.provider.getTransactionCount(from)
  const record = (address: string, hash: string, block?: number) => {
    state[key] = address
    state[`fqn:${key}`] = FQN[key]
    state[`args:${key}`] = json
    state[`done:${key}`] = hash
    if (block !== undefined) state[`block:${key}`] = String(block)
    save()
  }
  // A run that stopped between sending and recording left the nonce behind: look there before deploying again.
  const sent = state[`sent:${key}`]
  if (sent !== undefined) {
    const [sentNonce, sentArgs] = JSON.parse(sent)
    const address = ethers.getCreateAddress({ from, nonce: sentNonce })
    const pending = await ethers.provider.getTransactionCount(from, 'pending')
    if (nonce <= sentNonce && pending > sentNonce) fail(`${key} was sent at nonce ${sentNonce} and is still pending; run again once it is mined`)
    const code = await ethers.provider.getCode(address)
    if (nonce > sentNonce && code.length === (await artifacts.readArtifact(FQN[key])).deployedBytecode.length) {
      if (sentArgs !== json) fail(`${key} at ${address} was deployed with ${sentArgs}, not ${json}. To deploy again, start a new ${stateFile}`)
      record(address, 'recovered')
      console.log(`  found ${key} already on chain at ${address}`)
      return
    }
  }
  if (mainnet) await checkSepoliaLayout(from, [BigInt(nonce)])
  process.stdout.write(`  send  ${key} ${json} ...`)
  state[`sent:${key}`] = JSON.stringify([nonce, json]); save()
  const F = await ethers.getContractFactory(FQN[key], s)
  const c = await F.deploy(...args, { nonce })
  const receipt: any = await mined(ethers.provider as any, c.deploymentTransaction()!.hash, confirmations)
  const got = await c.getAddress()
  await eventually(`${key} code`, () => ethers.provider.getCode(got), (x) => x !== '0x')
  record(got, receipt.hash, receipt.blockNumber)
  console.log(` ok  ${got}  block ${receipt.blockNumber}  gas ${receipt.gasUsed.toLocaleString()}`)
}

async function main() {
  applyGasMargin(ethers.provider)
  const { chainId, id, rehearsal } = await chainAndMode()
  stateFile = process.env.STATE_FILE || path.join(process.cwd(), 'deployments', `${network.name}-margin${rehearsal ? '-rehearsal' : ''}.json`)
  if (fs.existsSync(stateFile)) state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  console.log('='.repeat(90))
  console.log(`Dex223 margin deployment -> chain ${id}${rehearsal ? ' (anvil rehearsal, deployer impersonated)' : ' (LIVE)'}`)
  console.log('='.repeat(90))
  const { factory, router } = stack(id)
  if (state.marginFactory && (!eq(state.marginFactory, factory) || !eq(state.marginRouter, router))) fail(`${stateFile} is for factory ${state.marginFactory} and router ${state.marginRouter}; start a new one for ${factory}`)
  const converter = await preflight(factory, router)
  const cfg = marginOracleConfig(chainId)
  await preflightMarginOracle(ethers.provider, cfg, state)
  const s = await signer(DEPLOYER[id], rehearsal)
  const from: string = await s.getAddress()
  await assertNothingPending(ethers.provider, from)

  const oracle = () => ethers.getContractAt(FQN.marginOracle, state.marginOracle, s) as Promise<any>
  const steps: Step[] = [{ kind: 'deploy', key: 'poolOracle', args: () => [factory, POOL_TWAP_WINDOW] }]
  if (cfg.twapSource) steps.push({ kind: 'deploy', key: 'twapSource', args: () => twapSourceArgs(cfg) })
  steps.push({ kind: 'deploy', key: 'marginOracle', args: () => anchoredOracleArgs(cfg, state.poolOracle, converter) })
  for (const t of cfg.tokens) {
    steps.push({
      kind: 'call', key: `marginOracle.setToken(${t.symbol})`,
      send: async () => { recordSetToken(state, t); save(); return (await oracle()).setToken(...setTokenArgs(t, state.twapSource)) },
      done: async () => tokenIsSet(await oracle(), t, state.twapSource),
    })
  }
  steps.push(
    {
      // Before the module: from here on every change to the oracle's prices waits two days.
      kind: 'call', key: 'marginOracle.finishSetup()',
      send: async () => { await assertNoDroppedTokens(state, cfg, await oracle()); return (await oracle()).finishSetup() },
      done: async () => await (await oracle()).setupFinished(),
    },
    { kind: 'deploy', key: 'marginModule', args: () => [factory, router, state.marginOracle] },
  )

  const nonce = BigInt(await ethers.provider.getTransactionCount(from))
  // A first look at the whole plan. runDeploy checks each address again when it sends, because a resumed run may
  // find steps already on chain and use other nonces than these.
  if (id === '1' && !Object.keys(state).some((k) => k.startsWith('sent:'))) {
    await checkSepoliaLayout(from, steps.flatMap((x, i) => (x.kind === 'deploy' ? [nonce + BigInt(i)] : [])))
  }

  const fee = await ethers.provider.getFeeData()
  const gwei = Number(ethers.formatUnits(fee.maxFeePerGas ?? fee.gasPrice ?? 0n, 'gwei'))
  console.log(`deployer   ${from}  balance ${ethers.formatEther(await ethers.provider.getBalance(from))} ETH  nonce ${nonce}`)
  console.log(`gas price  ~${gwei.toFixed(3)} gwei max fee`)
  console.log(`factory    ${factory}\nrouter     ${router}\nconverter  ${converter}`)
  if (!rehearsal && process.env.MAX_GWEI && gwei > Number(process.env.MAX_GWEI)) fail(`gas is ${gwei.toFixed(3)} gwei, above MAX_GWEI=${process.env.MAX_GWEI}; wait for a quieter block`)

  const confirmations = rehearsal ? 1 : 2
  state.marginFactory = factory
  state.marginRouter = router
  state.converter = converter
  save()
  console.log('\nexecuting:')
  let pricesChecked = false
  for (const st of steps) {
    if (st.kind === 'deploy') { await runDeploy(s, from, st.key, st.args(), confirmations, id === '1'); continue }
    if (state[`done:${st.key}`]) {
      // The settings may have been edited since. Stop before finishSetup closes the oracle on the old ones.
      await eventually(`${st.key} is recorded, but the chain does not match scripts/margin-oracle.ts`, st.done, (v) => v === true)
      console.log(`  skip  ${st.key}`); continue
    }
    if (await st.done()) { state[`done:${st.key}`] = 'recovered'; save(); console.log(`  found ${st.key} already on chain`); continue }
    if (!pricesChecked) { await checkMarginOracleConfig(ethers.provider, cfg); pricesChecked = true }
    process.stdout.write(`  send  ${st.key} ...`)
    const receipt: any = await mined(ethers.provider as any, (await st.send()).hash, confirmations)
    await eventually(`${st.key} effect`, st.done, (v) => v === true)
    state[`done:${st.key}`] = receipt.hash; state[`block:${st.key}`] = String(receipt.blockNumber); save()
    console.log(` ok  block ${receipt.blockNumber}  gas ${receipt.gasUsed.toLocaleString()}`)
  }

  console.log('\nverifying on-chain state:')
  const m: any = await ethers.getContractAt(FQN.marginModule, state.marginModule)
  const checks: [string, () => Promise<boolean>][] = [
    ...marginOracleChecks(cfg, await oracle(), await ethers.getContractAt(FQN.poolOracle, state.poolOracle), state, { factory, poolOracle: state.poolOracle, converter, twapSource: state.twapSource, owner: from }),
    ['marginModule factory / router / oracle', async () => eq(await m.factory(), factory) && eq(await m.router(), router) && eq(await m.priceOracle(), state.marginOracle)],
  ]
  let bad = 0
  for (const [label, fn] of checks) {
    let ok = false
    try { ok = await eventually(label, fn, (v) => v === true) } catch { ok = false }
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) bad++
  }

  console.log('\n' + '='.repeat(90))
  for (const k of Object.keys(FQN)) if (state[k]) console.log(`${k.padEnd(16)} ${state[k]}`)
  console.log(`\nstate: ${stateFile}`)
  console.log('\nstill to do by hand:')
  for (const x of MARGIN_FOLLOW_UP) console.log(`  - ${x}`)
  console.log(bad === 0 ? 'ALL CHECKS PASSED' : `${bad} CHECK(S) FAILED`)
  if (bad) process.exitCode = 1
}

main().catch((e) => { console.error(`\nABORTED: ${errorText(e)}`); process.exitCode = 1 })
