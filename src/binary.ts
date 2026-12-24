export default class BinaryParser {
  position = 0
  private view: DataView
  private length: number

  constructor(dataView: DataView) {
    this.view = dataView
    this.length = dataView.byteLength
  }

  available() {
    return this.length - this.position
  }

  getByte() {
    const ret = this.view.getUint8(this.position)
    this.position += 1
    return ret
  }

  getShort() {
    const ret = this.view.getInt16(this.position, true)
    this.position += 2
    return ret
  }

  getInt() {
    const ret = this.view.getInt32(this.position, true)
    this.position += 4
    return ret
  }

  // No native 64-bit read that lands in a `number`, so compose two 32-bit words
  // (deliberately not getBigUint64 — every caller is a file offset or a count
  // that stays well inside Number.MAX_SAFE_INTEGER, and a BigInt would have to
  // be converted back at each use site). hic-straw accumulated byte-by-byte
  // through a throwaway 8-element array, which is a per-entry allocation in the
  // block-index parse loop.
  getLong() {
    const low = this.view.getUint32(this.position, true)
    const high = this.view.getUint32(this.position + 4, true)
    this.position += 8
    return high * 0x1_0000_0000 + low
  }

  getString() {
    let s = ''
    let c = this.view.getUint8(this.position++)
    while (c !== 0) {
      s += String.fromCharCode(c)
      c = this.view.getUint8(this.position++)
    }
    return s
  }

  getFloat() {
    const ret = this.view.getFloat32(this.position, true)
    this.position += 4
    return ret
  }

  getDouble() {
    const ret = this.view.getFloat64(this.position, true)
    this.position += 8
    return ret
  }
}
