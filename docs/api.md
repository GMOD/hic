# API

## `new HicFile(config)`

| option                    | type                | description                                          |
| ------------------------- | ------------------- | ---------------------------------------------------- |
| `filehandle`              | `GenericFilehandle` | a `generic-filehandle2` handle (`RemoteFile`, …)     |
| `path`                    | `string`            | a local path, Node only                              |
| `reader`                  | `Reader`            | anything with `read(position, length, opts?)`        |
| `nvi`                     | `string`            | `"position,size"` of the normalization vector index  |
| `blockCacheMaxBytes`      | `number`            | block cache memory ceiling, default 128 MB           |
| `blockCacheIdleTimeoutMs` | `number`            | drop a block unread this long, default three minutes |
| `blockCacheBudget`        | `Budget`            | a `SharedBudget` shared with other files' caches     |

Pass exactly one of `filehandle`, `path` or `reader`. A `HicFile` reads nothing
until the first call. Every caller that arrives while the header parse is in
flight shares that parse, and the next call after a failure parses again.

`nvi` is optional and only matters for pre-v9 files, which do not record where
their normalization vector index is. Without it, the parser finds that position
by walking the expected-value vectors — a chain of small sequential reads,
incurred once per file. A v9 file records the position in its header, so the
parser skips the walk.

### What a file holds in memory

Each `HicFile` instance has three caches:

| cache        | holds                                           | capacity    |
| ------------ | ----------------------------------------------- | ----------- |
| block cache  | decompressed contacts, the only large entries   | 128 MB      |
| matrix cache | one block index per chromosome pair             | 512 entries |
| norm vector  | one vector slice per (type, chr, unit, binsize) | 64 entries  |

`blockCacheMaxBytes` sets that 128 MB ceiling, and it is the only capacity a
caller can change, because it is the only one bounding memory rather than a
working set. It bounds one file; a consumer holding several open passes one
`SharedBudget` from
[@gmod/shared-read-cache](https://www.npmjs.com/package/@gmod/shared-read-cache)
as `blockCacheBudget` to all of them, and blocks are then evicted
least-recently-used across every file. A block nothing has read for
`blockCacheIdleTimeoutMs` is dropped either way. The library derives the two entry caps from how many region pairs a
fetch runs at once (24 chromosomes make 300 pairs), so a caller setting them
would only repeat that calculation.
[dataflow.md](dataflow.md#why-so-much-of-it-is-yellow) explains what the
sharing saves.

Lower the ceiling where memory is tighter than bandwidth. The cache keeps a
block larger than the whole budget as its only entry, instead of evicting the
block as soon as it arrives.

## `getMetaData(opts?): Promise<HicMetadata>`

| field         | type           | description                      |
| ------------- | -------------- | -------------------------------- |
| `version`     | `number`       | file format version, 5 and up    |
| `genome`      | `string`       | genome ID, e.g. `'hg19'`         |
| `chromosomes` | `Chromosome[]` | the file's chromosomes, in order |
| `resolutions` | `number[]`     | bin sizes in bp, in file order   |

Each `Chromosome` has these fields:

| field   | type     | description                       |
| ------- | -------- | --------------------------------- |
| `index` | `number` | position in `chromosomes`, from 0 |
| `name`  | `string` | the name as the file stores it    |
| `size`  | `number` | length in bp                      |

## `getContactRecords(normalization, region1, region2, binsize, opts?)`

`getContactRecords` is the main read. `region1` is the x axis and `region2` the y axis; a region is
`{ chr, start, end }` with 0-based half-open coordinates, and `chr` must match
a name in `getMetaData().chromosomes` exactly. `binsize` is in base pairs.
`normalization` is one of `getNormalizationOptions()`, or `'NONE'`. `opts` is
`{ onProgress, signal, bothOrientations }` — see [Progress](#progress),
[Cancellation](#cancellation) and below.

A `HicRegion` has these fields:

| field   | type     | description     |
| ------- | -------- | --------------- |
| `chr`   | `string` | chromosome name |
| `start` | `number` | 0-based start   |
| `end`   | `number` | end, exclusive  |

The call resolves to an object with these fields:

| field                  | type             | description                                                                        |
| ---------------------- | ---------------- | ---------------------------------------------------------------------------------- |
| `records`              | `ContactRecords` | the contacts, as parallel arrays                                                   |
| `appliedNormalization` | `string`         | the normalization requested, or `'NONE'` when the file has no usable vector for it |

`ContactRecords` holds three arrays:

| field    | type           | description                                   |
| -------- | -------------- | --------------------------------------------- |
| `bin1`   | `Int32Array`   | bin index along region1's chromosome          |
| `bin2`   | `Int32Array`   | bin index along region2's chromosome          |
| `counts` | `Float32Array` | contact count, normalized if a vector applied |

The `bin1`, `bin2` and `counts` arrays are parallel and always the same length,
so `bin1.length` is the record count. Bin indices are absolute for their
chromosome, so multiply one by `binsize` to get a genomic coordinate.

Record **order is unspecified**. The result concatenates whole blocks, and a
fetch emits the blocks it already had cached before the ones it just read, so
the same query can come back with the same contacts in a different order. Sort
if you need one.

The result covers every bin **overlapping** the requested region, edge-
straddling ones included, so a region narrower than one bin still comes back
with that bin.

`appliedNormalization` names the scheme the reader applied. A file stores
normalization vectors per (type, chromosome, unit, binsize), so a request for
`'KR'` at a resolution that has no KR vector comes back as `'NONE'` with raw
counts rather than failing. So does one whose vector holds no usable factor for
the whole chromosome, which Juicer writes where its balancing failed.

With a normalization applied, the reader divides each count by the product of
its two bins' normalization factors. It leaves out every contact where that
product is 0 or NaN, because a bin with a zero or NaN normalization factor has
no normalized value. hic-straw and straw leave out the same contacts, while
Juicebox and juicer_tools keep a zero-factor contact as `Infinity`. A bin past
the end of the file's vector counts as NaN.
`appliedNormalization` still names the requested scheme when the reader leaves
contacts out.

`bin1` always runs along `region1` and `bin2` along `region2`, whatever the
order of the two regions. Between chromosomes the file holds one matrix, lower
chromosome index first, and the reader swaps a query the other way round and
swaps the records back. Within one chromosome the file holds only the
`bin1 <= bin2` half, so the reader places each stored contact in whichever
orientation lands it inside `region1` × `region2`; windows that overlap or nest
hold contacts of both kinds.

A contact with both ends inside both windows — any off-diagonal contact of
`(region, region)`, or one inside the overlap of two overlapping windows —
fits both ways round and comes back once. Pass `opts.bothOrientations` to get
it both ways round, as a dense matrix of the rectangle would hold it: a view
drawing the block between two regions of one chromosome wants that, and a view
drawing one region's triangle does not.

A region pair with no matrix at `binsize`, whether the file has no matrix for
the pair or only other binsizes of it, comes back with no records rather than
an error. Many files store inter-chromosomal maps only at coarse binsizes, so a
caller fetching every pair of a multi-region view meets this routinely.

## `getExpectedValues(normalization, region1, region2, binsize, opts?)`

`getExpectedValues` resolves to the expected contact count for a region pair,
the denominator of observed/expected, computed as straw computes it. Pass the
`appliedNormalization` the pair's `getContactRecords` call reported, since a
file stores one expected-value vector per normalization and binsize. `opts` is
`{ onProgress, signal }`.

The answer is an `ExpectedValues`, one of two shapes:

| `kind`    | fields                                          | expected count of `(bin1, bin2)`                |
| --------- | ----------------------------------------------- | ----------------------------------------------- |
| `'intra'` | `firstDistance: number`, `values: Float64Array` | `values[Math.abs(bin2 - bin1) - firstDistance]` |
| `'inter'` | `average: number`                               | `average`                                       |

- **Within a chromosome** the expected count depends on the distance between
  the two bins. `values` covers every distance the pair's bins span, already
  divided by the chromosome's scale factor, and holds the vector's last value
  past its end.
- **Between chromosomes** it is the map's average contact: its raw
  `sumCounts` over `floor(size / binsize)` bins on each side, whatever the
  normalization.

The call resolves to `undefined` where the file has no expected value: no
vector for that normalization at that binsize, a chromosome missing from the
file, or a version 5 file asked for a normalized one.

The first call walks the file's expected-value sections, which carry no index,
so it costs two reads per expected-value chunk; later calls read only the
distances they need. `onProgress` counts the chunks.

## `getTotalContacts(opts?): Promise<number | undefined>`

`getTotalContacts` resolves to the library's total contact count, read from
the whole-genome `ALL` map's `sumCounts`. Two libraries sequenced to different
depths compare once each count is scaled by its own total. The call resolves to
`undefined` for a file with no `ALL` map.

## `getNormalizationOptions(opts?): Promise<string[]>`

`getNormalizationOptions` resolves to the normalization types the file
contains, always starting with `'NONE'`, e.g.
`['NONE', 'VC', 'VC_SQRT', 'KR', 'SCALE']`. The parser builds the list while
loading the normalization vector index, so the first call may read from the
file. `opts` is
`{ onProgress, signal }` — see [Progress](#progress) and
[Cancellation](#cancellation).

## `clearCache()`

`clearCache` drops every cached block and credits its bytes back to a
`blockCacheBudget` at once, for a consumer closing a file it may hold on to.
The header and the block indexes stay, since they are small and re-reading them
costs a round trip.

## Progress

`getContactRecords` and `getNormalizationOptions` both take an optional
trailing `{ onProgress }`, called as `(current, total)` with `current` 0
before the phase starts and once more as each unit completes. The unit differs
by phase, but a caller can render `current / total` without knowing which unit
it is.

```ts
await hic.getContactRecords('KR', region, region, 100_000, {
  onProgress: (current, total) => {
    setLabel(`Downloading contacts ${Math.round((current / total) * 100)}%`)
  },
})
```

For `getContactRecords` (and `getBlocks`, which it calls) the unit is the
**block**. `total` is every block the query covers, and blocks already in the
cache are counted as done before the first read goes out, so a pan that reuses
most of its blocks starts most of the way along.

For `getNormalizationOptions` the unit is the **expected-value chunk**, and the
ticks come from the walk that locates the normalization vector index on a
pre-v9 file. That walk is two round trips per chunk which no buffer can merge,
and it is the slowest part of opening such a file, which is why `onProgress`
covers it. A file that records the index position (v9), or one opened with
`nvi`, does no walk and reports nothing.

The walk also runs only once per file, so `onProgress` reports it only to the
call that performs it. A later call joining a load that is already finished or
in flight is not waiting on reads, so it receives no progress calls.

## Cancellation

Every async method takes an optional `signal` in its trailing options object,
`getMetaData({ signal })` included. An abort rejects that call with the
signal's reason — a `DOMException` named `AbortError` unless `abort()` was given
one — and the parser hands the signal to every read, so a `RemoteFile` cancels
its fetch.

Concurrent callers share the header, normalization-index, matrix and
normalization-vector reads, and an abort cancels a shared read only once every
caller waiting on it has aborted; the others get their result. A caller with no
signal keeps a shared read alive for everyone. The caches never keep an aborted
read, so the next call reads again.

With a `Reader` that ignores the signal, an abort still cancels the call, but
later, because a block fetch checks the signal after its reads return and before
it decompresses.

Pass the signal per call. The header, normalization-index, matrix and
normalization-vector reads run under the shared read's own signal, which
`SharedReadCache` creates and which overrides one set on a `RemoteFile`
constructor, so a constructor signal no longer cancels them.

## Lower-level

`HicFile` also exposes lower-level methods, which are public for callers who
need them but are not the intended entry point: `init`, `getMatrix`, `getBlocks`, `readBlock`,
`getNormalizationVector`, `getNormVectorIndex`. Each async
one takes an optional trailing `{ signal }`; `getBlocks` and
`getNormVectorIndex` also take `{ onProgress }`.

`init` parses the header and footer and is idempotent, so a caller that knows a
fetch is coming can make that round trip early; every other method awaits it
anyway. Everything else on `HicFile` — the header walk, the footer parse, the
norm-vector-index discovery — is `private`, so this list is the whole surface.

## Exported types

`HicConfig`, `HicMetadata`, `HicRegion`, `Chromosome`, `Zoom`,
`ContactRecords`, `ExpectedValues`, `Reader`, `BaseOpts`, `ProgressCallback`,
`ProgressOpts`, `ContactRecordOpts`.

## `readerFromFilehandle(filehandle): Reader`

`readerFromFilehandle` adapts a `generic-filehandle2` handle — `read(length, position, opts)`
returning a `Uint8Array` — to the `read(position, length, opts)` returning
`ArrayBuffer` that this parser uses internally, passing `opts.signal` through.
The constructor calls it for you; the package exports it so you can wrap or
instrument reads.

A `Reader` must answer a read past end-of-file **short**, not throw. The header
walk reads speculatively past the end, because the master-index size is an
estimate. The parser also recognizes a file with no normalization data by a
zero-length answer to the norm-vector index probe. Every `generic-filehandle2` handle
behaves this way, remote 416s included.
