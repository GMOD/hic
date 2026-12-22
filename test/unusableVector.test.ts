import { expect, test } from 'vitest'

import { HicFile } from '../src/index.ts'
import { openTestHicInMemory } from './testFile.ts'

import type { HicRegion } from '../src/index.ts'

const RES = 2_500_000
const VALUE_BYTES = 8

const region = (chr: string, start = 0, end = 300_000_000): HicRegion => ({
  chr,
  start,
  end,
})

/**
 * The v8 test file with one vector's factors overwritten by NaN, all but the
 * last `keep`, as Juicer leaves a whole vector where its balancing failed.
 */
async function openMasked(norm: string, chr: string, keep = 0) {
  const inner = await openTestHicInMemory()
  const probe = new HicFile({ reader: inner })
  const { chromosomes } = await probe.getMetaData()
  const { index } = chromosomes.find(c => c.name === chr)!
  const entries = await probe.getNormVectorIndex()
  const { filePosition } = entries![`${norm}_${index}_BP_${RES}`]!
  const nValues = new DataView(await inner.read(filePosition, 4)).getInt32(
    0,
    true,
  )
  const from = filePosition + 4
  const to = from + (nValues - keep) * VALUE_BYTES
  const state = { vectorReads: 0 }
  const hic = new HicFile({
    reader: {
      async read(position: number, length: number) {
        const data = await inner.read(position, length)
        const view = new DataView(data)
        if (position >= from && position < to) {
          state.vectorReads++
        }
        for (let at = from; at < to; at += VALUE_BYTES) {
          const offset = at - position
          if (offset >= 0 && offset + VALUE_BYTES <= data.byteLength) {
            view.setFloat64(offset, Number.NaN, true)
          }
        }
        return data
      },
    },
  })
  return { hic, state }
}

test('a vector of nothing but NaN reads as a missing one', async () => {
  const { hic } = await openMasked('KR', '1')
  const raw = await hic.getContactRecords('NONE', region('1'), region('1'), RES)
  const kr = await hic.getContactRecords('KR', region('1'), region('1'), RES)
  expect(raw.records.bin1.length).toBeGreaterThan(0)
  expect(kr.appliedNormalization).toBe('NONE')
  expect(kr.records).toEqual(raw.records)
})

test('one failed chromosome leaves the others balanced, and its pairs raw', async () => {
  const { hic } = await openMasked('KR', '1')
  const own = await hic.getContactRecords('KR', region('2'), region('2'), RES)
  const pair = await hic.getContactRecords('KR', region('1'), region('2'), RES)
  expect(own.appliedNormalization).toBe('KR')
  expect(pair.appliedNormalization).toBe('NONE')
  expect(pair.records.bin1.length).toBeGreaterThan(0)
})

// a centromere: the file did balance the chromosome, and has nothing to report
// for this stretch of it
test('a masked window of a good vector stays masked', async () => {
  const { hic } = await openMasked('KR', '1', 5)
  const w = region('1', 0, 50_000_000)
  const { records, appliedNormalization } = await hic.getContactRecords(
    'KR',
    w,
    w,
    RES,
  )
  expect(appliedNormalization).toBe('KR')
  expect(records.bin1.length).toBe(0)
})

test('a failed vector is scanned once, however many windows ask', async () => {
  const { hic, state } = await openMasked('KR', '1')
  const w = region('1', 0, 20_000_000)
  await hic.getContactRecords('KR', w, w, RES)
  const after = state.vectorReads
  await hic.getContactRecords('KR', w, w, RES)
  expect(state.vectorReads).toBe(after)
})
