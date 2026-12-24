import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { HicFile } from '../src/index.ts'
import { openTestHicInMemory } from './testFile.ts'

import type { HicRegion, Reader } from '../src/index.ts'
import type { MockInstance } from 'vitest'

const RES = 2_500_000
const CHR1: HicRegion = { chr: '1', start: 0, end: 20_000_000 }

let err: MockInstance<typeof console.error>

beforeEach(() => {
  err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  err.mockRestore()
})

/** The v8 test file, with `spoil` deciding every read of its normalization data. */
async function openSpoiled(
  spoil: (read: () => Promise<ArrayBuffer>) => Promise<ArrayBuffer>,
) {
  const inner = await openTestHicInMemory()
  const probe = new HicFile({ reader: inner })
  await probe.getMetaData()
  const from = probe.normExpectedValueVectorsPosition!
  return new HicFile({
    reader: {
      read(position: number, length: number) {
        const read = () => inner.read(position, length)
        return position >= from ? spoil(read) : read()
      },
    },
  })
}

test('a failed read of the normalization index rejects, and the next call retries', async () => {
  let offline = true
  const hic = await openSpoiled(read =>
    offline ? Promise.reject(new Error('HTTP 503')) : read(),
  )
  await expect(hic.getNormalizationOptions()).rejects.toThrow('HTTP 503')
  await expect(hic.getContactRecords('KR', CHR1, CHR1, RES)).rejects.toThrow(
    'HTTP 503',
  )

  offline = false
  expect(await hic.getNormalizationOptions()).toContain('KR')
  const { appliedNormalization } = await hic.getContactRecords(
    'KR',
    CHR1,
    CHR1,
    RES,
  )
  expect(appliedNormalization).toBe('KR')
})

test('an unparseable normalization section reads as none, once', async () => {
  const spoil = vi.fn(async (read: () => Promise<ArrayBuffer>) =>
    (await read()).slice(0, 20),
  )
  const hic = await openSpoiled(spoil)
  expect(await hic.getNormalizationOptions()).toEqual(['NONE'])
  expect(err).toHaveBeenCalledTimes(1)
  const reads = spoil.mock.calls.length
  const { records, appliedNormalization } = await hic.getContactRecords(
    'KR',
    CHR1,
    CHR1,
    RES,
  )
  expect(appliedNormalization).toBe('NONE')
  expect(records.bin1.length).toBe(36)
  expect(spoil).toHaveBeenCalledTimes(reads)
})

/**
 * Refuses arguments no read could have with a TypeError, as
 * `generic-filehandle2` and `@gmod/range-cache-filehandle` do.
 */
function strictReader(bytes: ArrayBuffer): Reader {
  return {
    read(position: number, length: number) {
      const valid = (n: number) => Number.isSafeInteger(n) && n >= 0
      return valid(position) && valid(length) && length < 2 ** 32
        ? Promise.resolve(bytes.slice(position, position + length))
        : Promise.reject(new TypeError(`read(${position}, ${length})`))
    },
  }
}

// Where the v8 test file's normalization data holds the counts the walk trusts
async function layout() {
  const bytes = await (await openTestHicInMemory()).read(0, 10_000_000)
  const view = new DataView(bytes)
  const reads: [number, number][] = []
  const inner = strictReader(bytes)
  const probe = new HicFile({
    reader: {
      read(position, length) {
        reads.push([position, length])
        return inner.read(position, length)
      },
    },
  })
  await probe.getNormalizationOptions()
  const chunkCount = probe.normExpectedValueVectorsPosition!
  // the count, then the first chunk's type, unit and binsize
  let nValues = chunkCount + 4
  for (let strings = 0; strings < 2; nValues++) {
    strings += view.getUint8(nValues) === 0 ? 1 : 0
  }
  nValues += 4
  return {
    bytes,
    view,
    chunkCount,
    nValues,
    nFactors: nValues + 4 + view.getInt32(nValues, true) * 8,
    // the one read of a lone count the walk sends straight to the file
    indexCount: reads.find(([p, n]) => p > chunkCount && n === 4)![0],
  }
}

async function expectRawCounts(hic: HicFile) {
  expect(await hic.getNormalizationOptions()).toEqual(['NONE'])
  const { records, appliedNormalization } = await hic.getContactRecords(
    'KR',
    CHR1,
    CHR1,
    RES,
  )
  expect(appliedNormalization).toBe('NONE')
  expect(records.bin1.length).toBe(36)
}

test.each([
  ['indexCount', -5],
  ['indexCount', 2_000_000_000],
  ['nValues', -5],
  ['nValues', -2_000_000_000],
  ['nValues', 2_000_000_000],
  ['nFactors', -5],
  ['nFactors', 2_000_000_000],
  ['chunkCount', -5],
  ['chunkCount', 2_000_000_000],
] as const)(
  'a normalization section with a corrupt %s, %d, reads as none',
  async (field, value) => {
    const { bytes, view, ...offsets } = await layout()
    view.setInt32(offsets[field], value, true)
    await expectRawCounts(new HicFile({ reader: strictReader(bytes) }))
    expect(err).toHaveBeenCalledTimes(1)
    expect(err.mock.calls[0]![0]).toBeInstanceOf(RangeError)
  },
)

test('a normalization section of junk reads as none', async () => {
  const { bytes, chunkCount } = await layout()
  const junk = Uint8Array.from({ length: 5000 }, (_, i) => i * 7919 + 13)
  const spoiled = new Uint8Array(chunkCount + junk.length)
  spoiled.set(new Uint8Array(bytes, 0, chunkCount))
  spoiled.set(junk, chunkCount)
  await expectRawCounts(new HicFile({ reader: strictReader(spoiled.buffer) }))
})
