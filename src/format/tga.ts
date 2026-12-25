/** TGA decoder for the types the engine accepts (R_LoadTGA): true colour or grey, plain or run-length encoded. */
export interface Image {
  width: number;
  height: number;
  /** RGBA, top row first. */
  data: Uint8Array;
}

export function parseTga(bytes: Uint8Array): Image {
  if (bytes.length < 18) throw new Error('TGA: file too short');
  const type = bytes[2]!;
  const width = bytes[12]! | (bytes[13]! << 8);
  const height = bytes[14]! | (bytes[15]! << 8);
  const bpp = bytes[16]! >> 3;
  const rle = type === 10;
  const colour = (type === 2 || rle) && (bytes[16] === 24 || bytes[16] === 32);
  if (bytes[1] !== 0 || !(colour || (type === 3 && bytes[16] === 8))) throw new Error('TGA: unsupported type');
  if (!width || !height || width > 8192 || height > 8192) throw new Error('TGA: bad size');

  const data = new Uint8Array(width * height * 4);
  let at = 18 + bytes[0]!;
  // Like the engine, always take the file as bottom-up.
  const put = (pixel: number, from: number): void => {
    const x = pixel % width;
    const o = ((height - 1 - (pixel - x) / width) * width + x) * 4;
    data[o] = bytes[bpp === 1 ? from : from + 2]!;
    data[o + 1] = bytes[bpp === 1 ? from : from + 1]!;
    data[o + 2] = bytes[from]!;
    data[o + 3] = bpp === 4 ? bytes[from + 3]! : 255;
  };

  const total = width * height;
  if (!rle) {
    if (at + total * bpp > bytes.length) throw new Error('TGA: file cut off');
    for (let i = 0; i < total; i++, at += bpp) put(i, at);
    return { width, height, data };
  }
  for (let i = 0; i < total; ) {
    const head = bytes[at++];
    const run = head !== undefined && head >= 128;
    const count = Math.min(((head ?? 0) & 127) + 1, total - i);
    if (head === undefined || at + (run ? 1 : count) * bpp > bytes.length) throw new Error('TGA: file cut off');
    for (let k = 0; k < count; k++) put(i++, run ? at : at + k * bpp);
    at += (run ? 1 : count) * bpp;
  }
  return { width, height, data };
}
