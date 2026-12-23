import { expect } from 'chai'
import { logsInChunks, MIN_LOG_CHUNK } from '../scripts/fee-keeper'

describe('fee keeper log ranges', () => {
  /// An RPC that refuses more than `cap` blocks and returns every block it serves.
  const rpc = (cap: number, calls: number[] = []) => async (from: number, to: number) => {
    calls.push(to - from + 1)
    if (to - from + 1 > cap) throw new Error('invalid params')
    return Array.from({ length: to - from + 1 }, (_, i) => from + i)
  }
  const blocks = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

  it('reads every block once when the range is accepted', async () => {
    const calls: number[] = []
    expect(await logsInChunks(100, 25_099, 10_000, rpc(10_000, calls))).to.deep.eq(blocks(100, 25_099))
    expect(calls).to.deep.eq([10_000, 10_000, 5_000])
  })

  it('shrinks the range when refused, keeps the smaller size and misses nothing', async () => {
    const calls: number[] = []
    expect(await logsInChunks(1, 12_000, 10_000, rpc(3_000, calls))).to.deep.eq(blocks(1, 12_000))
    expect(calls).to.deep.eq([10_000, 5_000, 2_500, 2_500, 2_500, 2_500, 2_000])
  })

  it('fails when even a small range is refused', async () => {
    const calls: number[] = []
    let error = ''
    await logsInChunks(1, 50_000, 10_000, rpc(10, calls)).catch((e) => (error = e.message))
    expect(error).to.eq('invalid params')
    expect(Math.min(...calls)).to.be.gte(MIN_LOG_CHUNK)
  })

  it('retries a rate limit or timeout at the same size, after a pause', async () => {
    const calls: number[] = []
    const waits: number[] = []
    const flaky = ['Too Many Requests', 'Invalid JSON-RPC response received: <html>\n<title>502 Bad Gateway</title>']
    const query = async (from: number, to: number) => {
      const error = flaky.shift()
      calls.push(to - from + 1)
      if (error) throw new Error(error)
      return blocks(from, to)
    }
    expect(await logsInChunks(1, 20_000, 10_000, query, async (ms) => waits.push(ms))).to.deep.eq(blocks(1, 20_000))
    expect(calls).to.deep.eq([10_000, 10_000, 10_000, 10_000])
    expect(waits).to.deep.eq([1_000, 3_000])
  })

  it('halves the range when a timeout does not go away, and stops in the end', async () => {
    const calls: number[] = []
    let error = ''
    const query = async (from: number, to: number) => {
      calls.push(to - from + 1)
      throw new Error('request timed out')
    }
    await logsInChunks(1, 2_000, 2_000, query, async () => {}).catch((e) => (error = e.message))
    expect(error).to.eq('request timed out')
    expect(calls).to.deep.eq([2_000, 2_000, 2_000, 2_000, 1_000, 1_000, 1_000, 1_000, 500, 500, 500, 500])
  })

  it('rejects a LOG_CHUNK that is not a positive integer', async () => {
    for (const bad of [NaN, 0, -5, 1.5]) {
      let error = ''
      await logsInChunks(1, 10, bad, rpc(10)).catch((e) => (error = e.message))
      expect(error).to.eq('LOG_CHUNK must be a positive integer')
    }
  })
})
