/** lz4js ships no types. Only what ROCO calls is declared: it reads an LZ4 frame into a buffer of the size given. */
declare module 'lz4js' {
  export function decompress(src: Uint8Array, maxSize?: number): Uint8Array
}
