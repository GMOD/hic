import { inflateRawUnknownSize } from '@gmod/inflate'
import { SharedReadCache, throwIfAborted } from '@gmod/shared-read-cache'
import { LocalFile } from 'generic-filehandle2'

import { binWindow } from './binWindow.ts'
import BinaryParser from './binary.ts'
import BufferedFile from './bufferedFile.ts'
import Matrix from './matrix.ts'
import NormalizationVector, { hasUsableFactor } from './normalizationVector.ts'
import { readerFromFilehandle } from './reader.ts'

import type { ContactRecords } from './contactRecords.ts'
import type MatrixZoomData from './matrixZoomData.ts'
import type {
  BaseOpts,
  BlockIndexEntry,
  Chromosome,
  ContactRecordOpts,
  ExpectedValues,
  HicMetadata,
  HicRegion,
  ProgressOpts,
  Reader,
} from './types.ts'
import type { Budget } from '@gmod/shared-read-cache'
import type { GenericFilehandle } from 'generic-filehandle2'

const Short_MIN_VALUE = -32768
const DOUBLE = 8
const FLOAT = 4
const INT = 4

// Most bytes the walk to the normalization index asks for in one read sized by a
// count in the file. The entries of two million vectors fit. A larger index
// takes several reads, and a corrupt count runs the parse off the buffer's end.
const MAX_WALK_READ_BYTES = 64 * 1024 * 1024

/**
 * A count or position from that walk, checked before a read depends on it. A
 * filehandle refuses an impossible read with a TypeError, which a dropped
 * connection can also be; this throws a RangeError, as a DataView does for a
 * corrupt file.
 */
function checked(what: string, n: number) {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError(`invalid ${what} in hic file: ${n}`)
  }
  return n
}

interface MasterIndexEntry {
  start: number
  size: number
}

interface NormVectorIndex {
  entries: Record<string, BlockIndexEntry>
  types: string[]
}

interface SignalOpts extends ProgressOpts {
  signal: AbortSignal
}

/** One expected-value vector: its values on disk and its chromosome scale factors. */
interface ExpectedChunk {
  vector: NormalizationVector
  nValues: number
  chrScaleFactors: Map<number, number>
}

/** A walked expected-value section, and where the next section starts. */
interface ExpectedSection {
  chunks: Map<string, ExpectedChunk>
  end: number
}

function getExpectedKey(type: string, unit: string, binSize: number) {
  return `${type}_${unit}_${binSize}`
}

// The range of `|bin2 - bin1|` over two half-open bin windows.
function distanceRange(
  [x1, x2]: readonly [number, number],
  [y1, y2]: readonly [number, number],
) {
  const overlap = x1 < y2 && y1 < x2
  const nearest = overlap
    ? 0
    : Math.min(Math.abs(y1 - (x2 - 1)), Math.abs(x1 - (y2 - 1)))
  const farthest = Math.max(Math.abs(y2 - 1 - x1), Math.abs(x2 - 1 - y1))
  return [nearest, farthest] as const
}

export interface HicConfig {
  /** a `generic-filehandle2` handle, e.g. `RemoteFile` for a URL */
  filehandle?: GenericFilehandle
  /** a local path, node only */
  path?: string
  /** any object that can read `length` bytes at `position` */
  reader?: Reader
  /**
   * `"position,size"` of the normalization vector index, if it is known. Skips
   * the walk through the expected-value vectors that locating it otherwise
   * costs on a pre-v9 file.
   */
  nvi?: string
  /**
   * Ceiling on the decompressed contacts the block cache holds, in bytes.
   * Defaults to 128 MB. Lower it where the budget is tight and re-reading is
   * cheaper than the memory.
   */
  blockCacheMaxBytes?: number
  /**
   * Drop a cached block nothing has read for this long. Defaults to three
   * minutes, the window `@gmod/bam` and `@gmod/tabix` use; `0` keeps blocks
   * until the byte ceiling evicts them.
   */
  blockCacheIdleTimeoutMs?: number
  /**
   * A budget shared with other files' caches, in bytes, evicted
   * least-recently-used across all of them. `blockCacheMaxBytes` bounds one
   * file, which is no bound on a consumer holding several open.
   */
  blockCacheBudget?: Budget
}

// Cached blocks are the decompressed records and nothing else. hic-straw also
// hung the MatrixZoomData and the block-index entry off each Block; neither was
// ever read back, and the zoom data pinned a whole `blockIndex` record per
// cached block for the lifetime of the cache.
interface Block {
  blockNumber: number
  records: ContactRecords
}

/**
 * Copy a partially-filled decode buffer down to its true length, or hand it
 * back untouched when the filter dropped nothing. A `subarray` would be free
 * but keeps the whole oversized buffer reachable, and these land in a cache
 * that outlives the fetch.
 */
function truncateRecords(records: ContactRecords, n: number): ContactRecords {
  return n === records.bin1.length
    ? records
    : {
        bin1: records.bin1.slice(0, n),
        bin2: records.bin2.slice(0, n),
        counts: records.counts.slice(0, n),
      }
}

// Every cache here is sized against the same thing, and it is worth stating
// once: a fetch's working set is a function of the DISPLAYED REGION COUNT, and
// two of the three grow with its square.
//
// A multi-region view queries every `(i, j)` pair with `i <= j`, so N displayed
// regions is N(N+1)/2 pairs — a whole-genome human view is 24 regions and 300
// pairs. Each pair needs one matrix and its blocks; each region needs one
// normalization vector per chromosome. Sized for one region, these caches don't
// merely underperform, they invert: the entries a fetch will need again are
// evicted by the same fetch, so the cache costs eviction bookkeeping and
// returns nothing.
//
// Measured on `test/data/test.hic` (hg19, 2.5 Mb, 24 regions / 300 pairs),
// range reads for a fetch and then an identical repeat fetch — which is what
// every pan issues:
//
//   N   pairs |  before      |  after
//    4     10 |    29 /   0  |    29 /   0
//    5     15 |    40 /  15  |    40 /   0
//   10     55 |   130 / 110  |   130 /   0
//   24    300 |  1106 /1106  |   648 /   0
//
// The cliffs are exactly these three capacities. Note the first column: 41% of a
// cold whole-genome fetch's reads were re-reads of normalization vectors the
// same fetch had already fetched.
//
// Blocks became struct-of-arrays (see contactRecords.ts), so a cached contact is
// 12 bytes of untraced ArrayBuffer rather than ~55 on the GC-traced heap — but a
// block still holds every contact in its bin square, which is the one thing here
// that can hold real memory, and block sizes vary by more than an order of
// magnitude with binsize. Measured on the file above: 0.05 MB at 2.5 Mb, 0.23 MB
// at 100 kb. So the block cache's only bound is its byte budget.
//
// This is the one capacity here a caller can override (`blockCacheMaxBytes`),
// because it is the only one that bounds MEMORY. The two entry caps below are
// working-set sizes derived from how many region pairs a fetch runs at once,
// which the library knows and the caller would only have to rederive.
const BLOCK_CACHE_MAX_BYTES = 128 * 1024 * 1024
const BLOCK_CACHE_IDLE_TIMEOUT_MS = 3 * 60 * 1000
// One entry per (chrIdx1, chrIdx2), so the working set is the pair count.
// 512 covers a 31-region view; human whole-genome is 300. A matrix holds the
// block index for each of its BP zoom levels, which is small beside a block.
const MATRIX_CACHE_SIZE = 512
// One entry per (type, chrIdx, unit, binsize), so the working set is the
// displayed CHROMOSOME count, not the pair count — 64 covers a whole-genome
// human view twice over, which is the headroom a zoom step needs (binsize is in
// the key, so every entry misses at a new resolution). Entries are cheap:
// `NormalizationVector` retains only the queried slice ±1000 values.
const NORM_VECTOR_CACHE_SIZE = 64

// Keyed by `${zd.getKey()}_${blockNumber}`, which already carries the binsize,
// so no separate resolution generation is needed to keep entries apart —
// hic-straw's extra `resolution` field only made the cache single-resolution
// (every zoom step threw the previous level away).
function blockCacheWeight(block: Block | undefined) {
  if (!block) {
    return 0
  }
  const { bin1, bin2, counts } = block.records
  return bin1.byteLength + bin2.byteLength + counts.byteLength
}

function getNormalizationVectorKey(
  type: string,
  chrIdx: number,
  unit: string,
  resolution: number,
) {
  return `${type}_${chrIdx}_${unit}_${resolution}`
}

export class HicFile {
  private nvi: string | undefined
  private file: Reader

  // These caches share the in-flight read, not just its result. A
  // multi-region fetch runs its region pairs concurrently and they share
  // chromosomes, so caching only the result had every concurrent pair miss and
  // re-issue the same reads — measured +12 range requests on a 6-pair fetch.
  // `SharedReadCache` cancels a shared read only once every caller waiting on
  // it has aborted, and drops a rejection so the next caller retries.
  private headerCache = new SharedReadCache<string, void>()
  private normVectorIndexCache = new SharedReadCache<
    string,
    NormVectorIndex | undefined
  >()
  // 'raw' and 'normalized', each walked once: the sections carry no index, so
  // a chunk's position is known only by walking every chunk before it.
  private expectedSectionCache = new SharedReadCache<string, ExpectedSection>()
  private normVectorCache = new SharedReadCache<
    string,
    NormalizationVector | undefined
  >({ maxSize: NORM_VECTOR_CACHE_SIZE })
  private matrixCache = new SharedReadCache<string, Matrix | undefined>({
    maxSize: MATRIX_CACHE_SIZE,
  })
  // Assigned in the constructor rather than here, since its byte budget is
  // configurable and a field initializer cannot see `config`.
  private blockCache: SharedReadCache<string, Block | undefined>
  private normVectorIndexPosition = -1
  private normVectorIndexSize = -1

  private version = 0
  private genomeId = ''
  private footerPosition = 0
  // Where the raw (NONE) expected values begin, right after the master index.
  private expectedValuesPosition = 0
  // Where the file's normalization data begins, and so also where a file
  // carrying none of it ends. Public so a test can cut a real file there to
  // make that second shape.
  normExpectedValueVectorsPosition: number | undefined

  private chromosomes: Chromosome[] = []
  private chromosomeIndexMap = new Map<string, number>()
  private bpResolutions: number[] = []
  private masterIndex: Record<string, MasterIndexEntry> = {}
  private meta: HicMetadata | undefined

  constructor(config: HicConfig) {
    const {
      filehandle,
      path,
      reader,
      nvi,
      blockCacheMaxBytes = BLOCK_CACHE_MAX_BYTES,
      blockCacheIdleTimeoutMs = BLOCK_CACHE_IDLE_TIMEOUT_MS,
      blockCacheBudget,
    } = config
    this.nvi = nvi
    this.blockCache = new SharedReadCache({
      maxSize: blockCacheMaxBytes,
      sizeOf: blockCacheWeight,
      idleTimeoutMs: blockCacheIdleTimeoutMs,
      budget: blockCacheBudget,
    })
    if (reader) {
      this.file = reader
    } else if (filehandle) {
      this.file = readerFromFilehandle(filehandle)
    } else if (path) {
      this.file = readerFromFilehandle(new LocalFile(path))
    } else {
      throw new Error('must supply filehandle, path, or reader')
    }
  }

  /**
   * Drops every cached block, crediting their bytes back to a
   * `blockCacheBudget` at once rather than when the file is collected.
   */
  clearCache() {
    this.blockCache.clear()
  }

  async init(opts?: BaseOpts) {
    return this.headerCache.get('header', opts?.signal, signal =>
      this.readHeaderAndFooter(signal),
    )
  }

  async getMetaData(opts?: BaseOpts) {
    await this.init(opts)
    return this.meta!
  }

  // Parsed into locals and committed only at the end: a parse every caller
  // abandoned can still be running beside the one that replaced it, and a
  // transient failure part-way through must leave nothing half-written for the
  // retry to append to.
  private async readHeaderAndFooter(signal: AbortSignal) {
    let data = await this.file.read(0, 16, { signal })
    if (data.byteLength === 0) {
      throw new Error('File content is empty')
    }
    let binaryParser = new BinaryParser(new DataView(data))
    binaryParser.getString() // magic
    const version = binaryParser.getInt()
    if (version < 5) {
      throw new Error(`Unsupported hic version: ${version}`)
    }
    const footerPosition = binaryParser.getLong()

    const {
      masterIndex,
      expectedValuesPosition,
      normExpectedValueVectorsPosition,
    } = await this.readFooter(version, footerPosition, signal)

    const bodyPosition = Object.values(masterIndex).reduce(
      (min, entry) => Math.min(min, entry.start),
      Number.MAX_VALUE,
    )

    data = await this.file.read(16, bodyPosition - 16, { signal })
    binaryParser = new BinaryParser(new DataView(data))

    const genomeId = binaryParser.getString()

    let normVectorIndexPosition = -1
    let normVectorIndexSize = -1
    if (version >= 9) {
      normVectorIndexPosition = binaryParser.getLong()
      normVectorIndexSize = binaryParser.getLong()
    }

    let nAttributes = binaryParser.getInt()
    while (nAttributes-- > 0) {
      binaryParser.getString() // attribute key
      binaryParser.getString() // attribute value
    }

    const chromosomes: Chromosome[] = []
    const chromosomeIndexMap = new Map<string, number>()
    let nChrs = binaryParser.getInt()
    let i = 0
    while (nChrs-- > 0) {
      const chr = {
        index: i,
        name: binaryParser.getString(),
        size: version < 9 ? binaryParser.getInt() : binaryParser.getLong(),
      }
      chromosomes.push(chr)
      chromosomeIndexMap.set(chr.name, chr.index)
      i++
    }

    const bpResolutions: number[] = []
    let nBpResolutions = binaryParser.getInt()
    while (nBpResolutions-- > 0) {
      bpResolutions.push(binaryParser.getInt())
    }

    throwIfAborted(signal)
    this.version = version
    this.footerPosition = footerPosition
    this.expectedValuesPosition = expectedValuesPosition
    this.masterIndex = masterIndex
    this.normExpectedValueVectorsPosition = normExpectedValueVectorsPosition
    this.genomeId = genomeId
    this.normVectorIndexPosition = normVectorIndexPosition
    this.normVectorIndexSize = normVectorIndexSize
    this.chromosomes = chromosomes
    this.chromosomeIndexMap = chromosomeIndexMap
    this.bpResolutions = bpResolutions
    this.meta = {
      version,
      genome: genomeId,
      chromosomes,
      resolutions: bpResolutions,
    }
  }

  private async readFooter(
    version: number,
    footerPosition: number,
    signal: AbortSignal,
  ) {
    const skip = version < 9 ? 8 : 12
    let data = await this.file.read(footerPosition, skip, { signal })

    let binaryParser = new BinaryParser(new DataView(data))
    // Total size, master index + expected values
    const nBytes = version < 9 ? binaryParser.getInt() : binaryParser.getLong()
    let nEntries = binaryParser.getInt()

    // Estimate the size of the master index. String key length is unknown, be
    // conservative (100 bytes).
    const miSize = nEntries * (100 + 64 + 32)
    data = await this.file.read(
      footerPosition + skip,
      Math.min(miSize, nBytes),
      { signal },
    )
    binaryParser = new BinaryParser(new DataView(data))

    const masterIndex: Record<string, MasterIndexEntry> = {}
    while (nEntries-- > 0) {
      const key = binaryParser.getString()
      const pos = binaryParser.getLong()
      const size = binaryParser.getInt()
      masterIndex[key] = { start: pos, size }
    }

    const expectedValuesPosition = footerPosition + skip + binaryParser.position
    // Normalized expected values start after the expected values
    const normExpectedValueVectorsPosition =
      version > 5 ? footerPosition + (version < 9 ? 4 : 8) + nBytes : undefined
    return {
      masterIndex,
      expectedValuesPosition,
      normExpectedValueVectorsPosition,
    }
  }

  async getMatrix(chrIdx1: number, chrIdx2: number, opts?: BaseOpts) {
    await this.init(opts)
    return this.matrixCache.get(
      Matrix.getKey(chrIdx1, chrIdx2),
      opts?.signal,
      signal => this.readMatrix(chrIdx1, chrIdx2, signal),
    )
  }

  private async readMatrix(
    chrIdx1: number,
    chrIdx2: number,
    signal: AbortSignal,
  ) {
    const idx = this.masterIndex[Matrix.getKey(chrIdx1, chrIdx2)]
    let matrix: Matrix | undefined
    if (idx) {
      const data = await this.file.read(idx.start, idx.size, { signal })
      matrix = Matrix.parseMatrix(data, this.chromosomes)
    }
    return matrix
  }

  async getContactRecords(
    normalization: string,
    region1: HicRegion,
    region2: HicRegion,
    binsize: number,
    opts?: ContactRecordOpts,
  ) {
    await this.init(opts)

    const idx1 = this.chromosomeIndexMap.get(region1.chr)
    const idx2 = this.chromosomeIndexMap.get(region2.chr)

    // Between chromosomes the file holds one matrix, lower index first, so a
    // query the other way round is read swapped and swapped back.
    //
    // Within one chromosome it holds only `bin1 <= bin2`, and no single
    // orientation of the query covers every rectangle: windows that overlap or
    // nest hold contacts stored one way round and contacts stored the other.
    // Transposing on the windows' starts, as this reader did, still dropped
    // the contacts of a nested pair stored mirrored — `(50-150Mb, 50-80Mb)`
    // lost `(112.5Mb, 62.5Mb)`, stored as `(62.5Mb, 112.5Mb)`. So the query is
    // never swapped, and each stored contact is placed in whichever
    // orientation lands it in the rectangle. Block selection is already
    // symmetric there: v8 folds every block onto the stored triangle, and
    // v9's position-along-diagonal and depth ranges do not change when the
    // two windows swap.
    const transpose = idx1 !== undefined && idx2 !== undefined && idx1 > idx2
    const sameChr = idx1 !== undefined && idx1 === idx2
    const bothOrientations = sameChr && !!opts?.bothOrientations
    const r1 = transpose ? region2 : region1
    const r2 = transpose ? region1 : region2

    const [x1, x2] = binWindow(r1, binsize)
    const [y1, y2] = binWindow(r2, binsize)

    // Two independent read chains, so they run concurrently rather than in
    // sequence. The normalization vectors are keyed on (type, chr, unit,
    // binsize) and the blocks on the region pair; neither reads anything the
    // other produces, and awaiting them in order made every pair pay the SUM of
    // their round-trip depths instead of the deeper of the two.
    //
    // Both are two hops — norm-vector header then its values, matrix header then
    // its blocks — so a pair went 4 sequential waves deep where 2 will do
    // (`readChainDepth.test.ts` measures this against the real file). That is
    // the everyday single-region fetch; a multi-region view then runs several
    // pairs at a time on top of it. This loop is latency-bound, not CPU-bound.
    //
    // Vectors are loop-invariant across blocks either way, so they are still
    // resolved once per pair rather than per block, each paired with the bin
    // offset its values start at.
    const [norm, blocks] = await Promise.all([
      this.getNormVectors(normalization, r1, r2, binsize, opts),
      // The measurable half of the pair: blocks are counted and the two norm
      // vectors are not, because the vector chain is two hops whatever the
      // query and the block chain is the one that grows with the region.
      this.getBlocks(r1, r2, binsize, opts),
    ])
    throwIfAborted(opts?.signal)

    // Sum of the blocks' record counts bounds the survivors, so the output is
    // allocated once and filled by a write cursor. Blocks overlap the window
    // rather than nest in it, so the true count isn't known without either this
    // upper bound or a counting pre-pass over the same data.
    let capacity = 0
    for (const block of blocks) {
      if (block) {
        capacity += block.records.bin1.length
      }
    }
    if (bothOrientations) {
      capacity *= 2
    }
    const outBin1 = new Int32Array(capacity)
    const outBin2 = new Int32Array(capacity)
    const outCounts = new Float32Array(capacity)
    let n = 0

    // Hoisted, and written inline below rather than through a per-record
    // writer function, which measured twice as slow over 60k records. With no
    // vectors every factor is 1.
    const v1 = norm?.v1
    const v2 = norm?.v2
    const offset1 = norm?.offset1 ?? 0
    const offset2 = norm?.offset2 ?? 0

    for (const block of blocks) {
      // An undefined block is most likely a base-pair range outside the
      // chromosome
      if (!block) {
        continue
      }
      const { bin1, bin2, counts } = block.records
      const len = bin1.length
      for (let i = 0; i < len; i++) {
        const b1 = bin1[i]!
        const b2 = bin2[i]!
        const fits = b1 >= x1 && b1 < x2 && b2 >= y1 && b2 < y2
        const mirrored =
          sameChr &&
          b1 !== b2 &&
          (bothOrientations || !fits) &&
          b2 >= x1 &&
          b2 < x2 &&
          b1 >= y1 &&
          b1 < y2
        if (fits) {
          const nvnv = v1 && v2 ? v1[b1 - offset1]! * v2[b2 - offset2]! : 1
          if (nvnv !== 0 && !Number.isNaN(nvnv)) {
            outBin1[n] = b1
            outBin2[n] = b2
            outCounts[n] = counts[i]! / nvnv
            n++
          }
        }
        if (mirrored) {
          const nvnv = v1 && v2 ? v1[b2 - offset1]! * v2[b1 - offset2]! : 1
          if (nvnv !== 0 && !Number.isNaN(nvnv)) {
            outBin1[n] = b2
            outBin2[n] = b1
            outCounts[n] = counts[i]! / nvnv
            n++
          }
        }
      }
    }

    // Views, not copies: a caller concatenating several pairs' results copies
    // into its own exactly-sized arrays anyway.
    const contactRecords: ContactRecords = {
      bin1: outBin1.subarray(0, n),
      bin2: outBin2.subarray(0, n),
      counts: outCounts.subarray(0, n),
    }

    // What was actually applied, which is not always what was asked for:
    // normalization vectors are stored per (type, chr, unit, binsize), so a file
    // can offer KR at 5kb and nothing at 2.5Mb. hic-straw warns to the console
    // and silently hands back raw counts; reporting it lets a display tell the
    // user which scheme they are actually looking at.
    //
    // A swapped query is swapped back, so `bin1` always runs along `region1`:
    // the swap is decided from this file's chromosome indices, which a caller
    // would otherwise have to look up again to know which axis to un-swap.
    return {
      records: transpose
        ? {
            bin1: contactRecords.bin2,
            bin2: contactRecords.bin1,
            counts: contactRecords.counts,
          }
        : contactRecords,
      appliedNormalization: norm ? normalization : 'NONE',
    }
  }

  private async getNormVectors(
    normalization: string,
    r1: HicRegion,
    r2: HicRegion,
    binsize: number,
    opts?: BaseOpts,
  ) {
    if (!normalization || normalization === 'NONE') {
      return undefined
    }
    const signalOpts = { signal: opts?.signal }
    const [offset1, end1] = binWindow(r1, binsize)
    const [offset2, end2] = binWindow(r2, binsize)
    // Awaited in sequence, an inter-chromosomal pair would pay four
    // round-trip waves for what is two hops per vector.
    const [nv1, nv2] = await Promise.all([
      this.getNormalizationVector(normalization, r1.chr, binsize, signalOpts),
      this.getNormalizationVector(normalization, r2.chr, binsize, signalOpts),
    ])
    if (!nv1 || !nv2) {
      return undefined
    }
    const [v1, v2] = await Promise.all([
      nv1.getValues(offset1, end1, signalOpts),
      nv2.getValues(offset2, end2, signalOpts),
    ])
    // A window with no usable factor is a masked stretch of a good vector, or
    // any stretch of a failed one, which is as good as missing: applied, it
    // would leave out every contact on the chromosome.
    const [usable1, usable2] = await Promise.all([
      hasUsableFactor(v1) || nv1.isUsable(signalOpts),
      hasUsableFactor(v2) || nv2.isUsable(signalOpts),
    ])
    return usable1 && usable2 ? { v1, v2, offset1, offset2 } : undefined
  }

  async getBlocks(
    region1: HicRegion,
    region2: HicRegion,
    binSize: number,
    opts?: ProgressOpts,
  ) {
    const blockKey = (blockNumber: number, zd: MatrixZoomData) =>
      `${zd.getKey()}_${blockNumber}`

    await this.init(opts)
    const idx1 = this.chromosomeIndexMap.get(region1.chr)
    const idx2 = this.chromosomeIndexMap.get(region2.chr)

    let blocks: (Block | undefined)[] = []
    if (idx1 === undefined) {
      console.warn(`No chromosome named: ${region1.chr}`)
    } else if (idx2 === undefined) {
      console.warn(`No chromosome named: ${region2.chr}`)
    } else {
      // A chr pair with no matrix, or none at this binsize, is routine, not an
      // anomaly: plenty of .hic files store no inter-chromosomal maps, or only
      // coarse ones, and a multi-region view asks for every pair. Answering
      // with no blocks, rather than warning or throwing once per pair per
      // fetch, leaves that for the caller to notice or ignore.
      const signalOpts = { signal: opts?.signal }
      const matrix = await this.getMatrix(idx1, idx2, signalOpts)
      const zd = matrix?.getZoomData(binSize)
      if (zd) {
        const blockNumbers = zd.getBlockNumbers(region1, region2, this.version)
        const keys = blockNumbers.map(num => blockKey(num, zd))
        const cached = keys.map(key => this.blockCache.has(key))

        // Cached blocks are already done, not absent: a pan that reuses most
        // of its blocks reads most of the way along rather than restarting at
        // zero, which is what the bar should say — the work left is the reads.
        // A block another fetch has in flight counts as cached too.
        //
        // A query covering no blocks at all reports nothing rather than `0, 0`:
        // there is no fraction in it, and a caller dividing would get NaN.
        const { onProgress } = opts ?? {}
        const total = blockNumbers.length
        let done = cached.filter(Boolean).length
        if (total > 0) {
          onProgress?.(done, total)
        }
        // One `Promise.all`, so every block is issued in one wave: what a
        // remote file pays is round-trip DEPTH, and counting the completions
        // must not turn one wave into a queue. `readChainDepth` pins that.
        //
        // A block number missing from the index has no data, so it skips the
        // cache, which would otherwise keep a weightless entry for it forever.
        blocks = await Promise.all(
          blockNumbers.map(async (num, i) => {
            const block = zd.blockIndex[num]
              ? await this.blockCache.get(keys[i]!, opts?.signal, signal =>
                  this.readBlock(num, zd, { signal }),
                )
              : undefined
            if (!cached[i]) {
              done++
              onProgress?.(done, total)
            }
            return block
          }),
        )
      }
    }
    return blocks
  }

  async readBlock(blockNumber: number, zd: MatrixZoomData, opts?: BaseOpts) {
    const idx = zd.blockIndex[blockNumber]

    let block: Block | undefined
    if (idx) {
      const data = await this.file.read(idx.filePosition, idx.size, {
        signal: opts?.signal,
      })
      throwIfAborted(opts?.signal)
      // `.subarray(2)` drops the zlib header: libdeflate's raw-deflate path is
      // the fast one, and a `.hic` records only a block's *compressed* size, so
      // there is no known output size to hand the exact-size entry point.
      // `inflateRawUnknownSize` guesses 4x the input, which clears this
      // format's ~2.3x ratio in one pass.
      const plain = await inflateRawUnknownSize(
        new Uint8Array(data).subarray(2),
      )
      const parser = new BinaryParser(
        new DataView(plain.buffer, plain.byteOffset, plain.byteLength),
      )
      // Total records in the block, whatever encoding follows — so every branch
      // below knows its exact (or, for the dense encoding, upper-bound) size
      // before it starts reading and never has to grow an array.
      const nRecords = parser.getInt()
      block = { blockNumber, records: this.parseBlockRecords(parser, nRecords) }
    }
    return block
  }

  /**
   * Decode one block's records straight into typed arrays.
   *
   * Every encoding here knows its length up front, so each array is allocated
   * once and filled by a write cursor. Where a filter can drop records (the
   * dense encoding's empty cells) the arrays are sized to the upper bound and
   * copied down to the true length at the end — blocks are cached for the life
   * of the session, so it is worth one memcpy not to pin an oversized buffer.
   */
  private parseBlockRecords(
    parser: BinaryParser,
    nRecords: number,
  ): ContactRecords {
    if (this.version < 7) {
      const bin1 = new Int32Array(nRecords)
      const bin2 = new Int32Array(nRecords)
      const counts = new Float32Array(nRecords)
      for (let i = 0; i < nRecords; i++) {
        bin1[i] = parser.getInt()
        bin2[i] = parser.getInt()
        counts[i] = parser.getFloat()
      }
      return { bin1, bin2, counts }
    }

    const binXOffset = parser.getInt()
    const binYOffset = parser.getInt()

    const useFloatContact = parser.getByte() === 1
    const useIntXPos = this.version < 9 ? false : parser.getByte() === 1
    const useIntYPos = this.version < 9 ? false : parser.getByte() === 1
    const type = parser.getByte()

    if (type === 1) {
      // List-of-rows representation. The rows partition the block's records, so
      // `nRecords` sizes the arrays exactly; the overflow check is a
      // corrupt-file guard, not a growth path.
      const bin1 = new Int32Array(nRecords)
      const bin2 = new Int32Array(nRecords)
      const counts = new Float32Array(nRecords)
      let n = 0
      const rowCount = useIntYPos ? parser.getInt() : parser.getShort()
      for (let i = 0; i < rowCount; i++) {
        const dy = useIntYPos ? parser.getInt() : parser.getShort()
        const binY = binYOffset + dy
        const colCount = useIntXPos ? parser.getInt() : parser.getShort()
        if (n + colCount > nRecords) {
          throw new Error(
            `hic block declares ${nRecords} records but its rows hold more`,
          )
        }
        for (let j = 0; j < colCount; j++) {
          bin1[n] =
            binXOffset + (useIntXPos ? parser.getInt() : parser.getShort())
          bin2[n] = binY
          counts[n] = useFloatContact ? parser.getFloat() : parser.getShort()
          n++
        }
      }
      return truncateRecords({ bin1, bin2, counts }, n)
    }

    if (type === 2) {
      // Dense representation: `nPts` counts every cell of the w-wide rectangle,
      // empty ones included, so it is an upper bound on the surviving records.
      const nPts = parser.getInt()
      const w = parser.getShort()
      const bin1 = new Int32Array(nPts)
      const bin2 = new Int32Array(nPts)
      const counts = new Float32Array(nPts)
      let n = 0
      for (let i = 0; i < nPts; i++) {
        // read unconditionally: the parser advances a fixed stride per cell
        // whether or not the cell holds a value
        const c = useFloatContact ? parser.getFloat() : parser.getShort()
        // NaN (float) and Short_MIN_VALUE (int) are the "no value" markers
        if (useFloatContact ? !Number.isNaN(c) : c !== Short_MIN_VALUE) {
          const row = Math.floor(i / w)
          bin1[n] = binXOffset + (i - row * w)
          bin2[n] = binYOffset + row
          counts[n] = c
          n++
        }
      }
      return truncateRecords({ bin1, bin2, counts }, n)
    }

    throw new Error(`Unknown block type: ${type}`)
  }

  async getNormalizationVector(
    type: string,
    chr: string,
    binSize: number,
    opts?: BaseOpts,
  ) {
    await this.init(opts)

    const chrIdx = this.chromosomeIndexMap.get(chr)
    if (chrIdx === undefined) {
      return undefined
    }
    const key = getNormalizationVectorKey(type, chrIdx, 'BP', binSize)

    // Sharing the in-flight read is what keeps concurrent region pairs sharing
    // one vector: a chromosome appears in every pair it takes part in, so with a
    // result-only cache each of those pairs missed while the first was still in
    // flight and read the header again — and then held its own
    // `NormalizationVector`, whose value cache is per instance, so the whole
    // vector was re-read too.
    //
    // A file with no vectors at all, or none for this (type, chr, unit,
    // binsize), simply answers undefined and the caller falls back to raw
    // counts. hic-straw warns to the console here; that fires once per
    // chromosome per region pair per fetch, and the console is the wrong place
    // for it anyway — `getContactRecords` reports the normalization it actually
    // applied instead.
    return this.normVectorCache.get(key, opts?.signal, signal =>
      this.readNormalizationVector(key, signal),
    )
  }

  private async readNormalizationVector(key: string, signal: AbortSignal) {
    const idx = (await this.getNormVectorIndex({ signal }))?.[key]
    if (!idx) {
      return undefined
    }
    const data = await this.file.read(idx.filePosition, 8, { signal })
    const parser = new BinaryParser(new DataView(data))
    const nValues = this.version < 9 ? parser.getInt() : parser.getLong()
    const dataType = this.version < 9 ? DOUBLE : FLOAT
    const filePosition =
      this.version < 9 ? idx.filePosition + 4 : idx.filePosition + 8
    return new NormalizationVector(this.file, filePosition, nValues, dataType)
  }

  async getNormVectorIndex(opts?: ProgressOpts) {
    return (await this.getParsedNormVectorIndex(opts))?.entries
  }

  private async getParsedNormVectorIndex(opts?: ProgressOpts) {
    // await init() before the version gate, not after: this class defaults
    // `version` to 0, so checking it before the header is parsed would answer
    // "no index" for every file rather than for a v5 one.
    await this.init(opts)
    if (this.version < 6) {
      return undefined
    }
    // Memoize the *attempt*, not just a populated result. A legal (if uncommon)
    // v8 file with no norm vectors has no index, and re-running the discovery
    // on every call cost two calls per region pair per fetch, each walking the
    // whole normalized-expected-values section with a chain of sequential range
    // reads, only to rediscover there is nothing there.
    //
    // The walk runs once, so its progress belongs to the call that performs
    // it: the fill is per call, so a caller joining an in-flight or finished
    // load is not waiting on reads and is told nothing.
    return this.normVectorIndexCache.get('nvi', opts?.signal, signal =>
      this.loadNormVectorIndex({ signal, onProgress: opts?.onProgress }),
    )
  }

  private async loadNormVectorIndex(opts: SignalOpts) {
    if (this.normVectorIndexPosition > 0 && this.normVectorIndexSize > 0) {
      return this.readNormVectorIndex(
        {
          start: this.normVectorIndexPosition,
          size: this.normVectorIndexSize,
        },
        opts.signal,
      )
    } else if (this.nvi) {
      const nviArray = decodeURIComponent(this.nvi).split(',')
      return this.readNormVectorIndex(
        {
          start: parseInt(nviArray[0]!),
          size: parseInt(nviArray[1]!),
        },
        opts.signal,
      )
    } else {
      try {
        return await this.readNormExpectedValuesAndNormVectorIndex(opts)
      } catch (e) {
        throwIfAborted(opts.signal)
        // Only a section that doesn't parse, which a DataView and `checked`
        // report as a RangeError, reads as "no normalization", and it is
        // cached as that. A failed read rejects as it does on a v9 file, so
        // the next call retries; cached, one dropped request would cost the
        // file its normalizations for good.
        //
        // A file with no norm vectors never arrives here: a read past EOF comes
        // back short, and the walk answers that itself.
        if (!(e instanceof RangeError)) {
          throw e
        }
        console.error(e)
        return undefined
      }
    }
  }

  async getNormalizationOptions(opts?: ProgressOpts) {
    return (await this.getParsedNormVectorIndex(opts))?.types ?? ['NONE']
  }

  private async readNormVectorIndex(
    range: { start: number; size: number },
    signal: AbortSignal,
  ) {
    const data = await this.file.read(range.start, range.size, { signal })
    const binaryParser = new BinaryParser(new DataView(data))
    const index: NormVectorIndex = { entries: {}, types: ['NONE'] }
    let nEntries = binaryParser.getInt()
    while (nEntries-- > 0) {
      this.parseNormVectorEntry(binaryParser, index)
    }
    return index
  }

  // Used when the position of the norm vector index is unknown: read through
  // the expected values to find the index.
  private async readNormExpectedValuesAndNormVectorIndex(opts: SignalOpts) {
    const { signal } = opts
    let index: NormVectorIndex | undefined
    if (this.normExpectedValueVectorsPosition !== undefined) {
      const nviStart = (await this.getExpectedSection('normalized', opts)).end
      const data = await this.file.read(nviStart, INT, { signal })
      // Possible if there are no norm vectors. A legal v8 file, though uncommon.
      if (data.byteLength !== 0) {
        const nEntries = checked(
          'index entry count',
          new BinaryParser(new DataView(data)).getInt(),
        )
        const found: NormVectorIndex = { entries: {}, types: ['NONE'] }

        let position = nviStart + INT
        let requested = Math.min(nEntries * 30, MAX_WALK_READ_BYTES)
        let buf = await this.file.read(position, requested, { signal })
        let parser = new BinaryParser(new DataView(buf))
        for (let n = nEntries; n > 0; n--) {
          // A short read means the buffer already runs to EOF, and refilling
          // it would only return the same bytes again.
          if (parser.available() < 100 && buf.byteLength === requested) {
            position += parser.position
            requested = Math.min(Math.max(1000, n * 30), MAX_WALK_READ_BYTES)
            buf = await this.file.read(position, requested, { signal })
            parser = new BinaryParser(new DataView(buf))
          }
          this.parseNormVectorEntry(parser, found)
        }
        throwIfAborted(signal)
        index = found
      }
    }
    return index
  }

  /**
   * The expected count for a region pair at `binsize`, the denominator of
   * observed/expected, as straw computes it. `normalization` must be the one
   * the pair's records carry (`getContactRecords`' `appliedNormalization`),
   * since each normalization has its own vector. Undefined where the file has
   * no expected value for it: no vector at this binsize, or a version 5 file
   * asked for a normalized one.
   *
   * Within a chromosome the vector is read for only the distances the pair
   * spans. Between chromosomes straw divides by the map's average contact, the
   * raw `sumCounts` over its bins, whatever the normalization.
   */
  async getExpectedValues(
    normalization: string,
    region1: HicRegion,
    region2: HicRegion,
    binsize: number,
    opts?: ProgressOpts,
  ): Promise<ExpectedValues | undefined> {
    await this.init(opts)
    const idx1 = this.chromosomeIndexMap.get(region1.chr)
    const idx2 = this.chromosomeIndexMap.get(region2.chr)
    if (idx1 === undefined || idx2 === undefined) {
      return undefined
    }
    if (idx1 !== idx2) {
      const matrix = await this.getMatrix(idx1, idx2, opts)
      const zd = matrix?.getZoomData(binsize)
      if (!zd) {
        return undefined
      }
      // straw's bin counts leave out a chromosome's partial last bin
      const nBins1 = Math.max(
        1,
        Math.floor(this.chromosomes[idx1]!.size / binsize),
      )
      const nBins2 = Math.max(
        1,
        Math.floor(this.chromosomes[idx2]!.size / binsize),
      )
      return { kind: 'inter', average: zd.sumCounts / nBins1 / nBins2 }
    }
    const normalized = !!normalization && normalization !== 'NONE'
    if (normalized && this.normExpectedValueVectorsPosition === undefined) {
      return undefined
    }
    const section = await this.getExpectedSection(
      normalized ? 'normalized' : 'raw',
      opts ?? {},
    )
    const chunk = section.chunks.get(
      getExpectedKey(normalized ? normalization : 'NONE', 'BP', binsize),
    )
    if (!chunk || chunk.nValues === 0) {
      return undefined
    }
    const [first, last] = distanceRange(
      binWindow(region1, binsize),
      binWindow(region2, binsize),
    )
    const signalOpts = { signal: opts?.signal }
    const stored = await chunk.vector.getValues(first, last + 1, signalOpts)
    const tail =
      stored.length < last + 1 - first
        ? (
            await chunk.vector.getValues(
              chunk.nValues - 1,
              chunk.nValues,
              signalOpts,
            )
          )[0]!
        : 0
    // straw divides by 1 where the section names no factor for the chromosome
    const factor = chunk.chrScaleFactors.get(idx1) ?? 1
    const values = new Float64Array(last + 1 - first)
    for (let i = 0; i < values.length; i++) {
      values[i] = (i < stored.length ? stored[i]! : tail) / factor
    }
    return { kind: 'intra', firstDistance: first, values }
  }

  /**
   * The library's total contact count, the `ALL` whole-genome map's
   * `sumCounts`: what scales two libraries of different depth against each
   * other. Undefined for a file with no `ALL` map.
   */
  async getTotalContacts(opts?: BaseOpts) {
    await this.init(opts)
    const all = this.chromosomes.find(chr => chr.name.toUpperCase() === 'ALL')
    const zd = all
      ? (await this.getMatrix(all.index, all.index, opts))?.getZoomLevels()[0]
      : undefined
    return zd?.sumCounts
  }

  private async getExpectedSection(
    section: 'raw' | 'normalized',
    opts: ProgressOpts,
  ) {
    return this.expectedSectionCache.get(section, opts.signal, signal =>
      this.walkExpectedSection(
        section === 'raw'
          ? this.expectedValuesPosition
          : this.normExpectedValueVectorsPosition!,
        section === 'normalized',
        { signal, onProgress: opts.onProgress },
      ),
    )
  }

  // Walk one expected-value section, recording where each chunk's values sit
  // and its chromosome scale factors. The normalized section's end is also
  // where a pre-v9 file's normalization vector index begins.
  //
  // A chunk's two reads land a whole expected-value vector apart — one per bin
  // of the genome's longest chromosome, so megabytes at a fine binsize — which
  // is further than the buffer reaches. On a remote file that is two round
  // trips per chunk that nothing can merge, and it is why this walk, not the
  // index it leads to, is the slow part of opening a pre-v9 file. It is also
  // why the chunk is the unit worth counting: known before the first read, each
  // costing about the same. Chunks are walked in order, since each one's size
  // is known only once the one before it has been parsed.
  private async walkExpectedSection(
    start: number,
    normalized: boolean,
    opts: SignalOpts,
  ): Promise<ExpectedSection> {
    const { signal, onProgress } = opts
    const version = this.version
    const valueSize = version < 9 ? DOUBLE : FLOAT
    const file = new BufferedFile({ file: this.file, size: 256000 })
    const chunks = new Map<string, ExpectedChunk>()
    const data = await file.read(checked('position', start), INT, { signal })
    // A file with no normalization at all ends where the normalized section
    // would start, so the count this is about to read is past EOF. A v9 file
    // that records no norm-vector-index position takes the v8 discovery path,
    // which starts by walking a section that isn't there, so the empty answer
    // has to come from here.
    if (data.byteLength < INT) {
      return { chunks, end: start }
    }
    const nEntries = checked(
      'expected-value chunk count',
      new BinaryParser(new DataView(data)).getInt(),
    )
    if (nEntries > 0) {
      onProgress?.(0, nEntries)
    }
    let position = start + INT
    for (let done = 0; done < nEntries; done++) {
      let parser = new BinaryParser(
        new DataView(await file.read(position, 500, { signal })),
      )
      const type = normalized ? parser.getString() : 'NONE'
      const unit = parser.getString()
      const binSize = parser.getInt()
      const nValues = checked(
        'expected value count',
        version < 9 ? parser.getInt() : parser.getLong(),
      )
      const valuesPosition = position + parser.position
      const factorsPosition = checked(
        'position',
        valuesPosition + nValues * valueSize,
      )

      parser = new BinaryParser(
        new DataView(await file.read(factorsPosition, INT, { signal })),
      )
      const nFactors = checked('scale factor count', parser.getInt())
      const factorBytes = nFactors * (INT + valueSize)
      const end = checked('position', factorsPosition + INT + factorBytes)
      parser = new BinaryParser(
        new DataView(
          await file.read(
            factorsPosition + INT,
            Math.min(factorBytes, MAX_WALK_READ_BYTES),
            { signal },
          ),
        ),
      )
      const chrScaleFactors = new Map<number, number>()
      for (let i = 0; i < nFactors; i++) {
        const chrIdx = parser.getInt()
        chrScaleFactors.set(
          chrIdx,
          version < 9 ? parser.getDouble() : parser.getFloat(),
        )
      }
      chunks.set(getExpectedKey(type, unit, binSize), {
        vector: new NormalizationVector(
          this.file,
          valuesPosition,
          nValues,
          valueSize,
        ),
        nValues,
        chrScaleFactors,
      })
      position = end
      onProgress?.(done + 1, nEntries)
    }
    return { chunks, end: position }
  }

  private parseNormVectorEntry(
    binaryParser: BinaryParser,
    index: NormVectorIndex,
  ) {
    const type = binaryParser.getString() // 15
    const chrIdx = binaryParser.getInt() // 4
    const unit = binaryParser.getString() // 3
    const binSize = binaryParser.getInt() // 4
    const filePosition = binaryParser.getLong() // 8
    const sizeInBytes =
      this.version < 9 ? binaryParser.getInt() : binaryParser.getLong() // 4:8
    const key = getNormalizationVectorKey(type, chrIdx, unit, binSize)

    if (!index.types.includes(type)) {
      index.types.push(type)
    }
    index.entries[key] = { filePosition, size: sizeInBytes }
  }
}
