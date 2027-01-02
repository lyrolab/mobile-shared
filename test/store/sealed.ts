import { crc32 } from "node:zlib"

/** Writes the checksum of every chunk again, after a test changed one. */
export function sealed(file: Buffer): Buffer {
  for (let offset = 8; offset < file.length;) {
    const end = offset + 8 + file.readUInt32BE(offset)
    file.writeUInt32BE(crc32(file.subarray(offset + 4, end)), end)
    offset = end + 4
  }
  return file
}
