// Test files made here: PNG pictures (small, or big and full of noise so
// they can't be shown as they are), a small PDF, and reading a zip.
import zlib from "node:zlib";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** An RGB PNG, `pixel(x, y)` giving each pixel's colour. */
export function png(w: number, h: number, pixel: (x: number, y: number) => [number, number, number]): Buffer {
  const row = w * 3 + 1, raw = Buffer.alloc(row * h);
  for (let y = 0; y < h; y++) {
    raw[y * row] = 0;
    for (let x = 0; x < w; x++) raw.set(pixel(x, y), y * row + 1 + x * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A small picture of one colour. */
export const solidPng = (rgb: [number, number, number], w = 64, h = 48) => png(w, h, () => rgb);

/** A picture of random noise: PNG can't compress it, so it's big. */
export function noisyPng(w: number, h: number, seed = 1): Buffer {
  let s = seed >>> 0 || 1;
  const next = () => ((s ^= s << 13), (s ^= s >>> 17), (s ^= s << 5), (s >>> 0) & 255);
  return png(w, h, () => [next(), next(), next()]);
}

/** A one-page PDF saying `text`; `band`: a page that size, with a band of that colour across its top (to tell its first page in a picture of it). */
export function pdf(text: string, band?: { rgb: [number, number, number]; w?: number; h?: number }): Buffer {
  const w = band?.w ?? 300, h = band?.h ?? 200;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>`,
    (() => {
      const fill = band ? `${band.rgb.map((c) => (c / 255).toFixed(3)).join(" ")} rg 0 ${h - h / 4} ${w} ${h / 4} re f 0 g ` : "";
      const s = `${fill}BT /F1 18 Tf 20 ${band ? h / 2 : 100} Td (${text}) Tj ET`;
      return `<< /Length ${s.length} >>\nstream\n${s}\nendstream`;
    })(),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** A zip's entries (stored, as the page makes them), by name; each CRC checked. */
export function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let i = 0;
  while (i + 30 <= buf.length && buf.readUInt32LE(i) === 0x04034b50) {
    const method = buf.readUInt16LE(i + 8), crc = buf.readUInt32LE(i + 14), size = buf.readUInt32LE(i + 18);
    const nlen = buf.readUInt16LE(i + 26), xlen = buf.readUInt16LE(i + 28);
    if (method !== 0) throw new Error(`zip entry compressed with method ${method}`);
    const name = buf.toString("utf8", i + 30, i + 30 + nlen);
    const start = i + 30 + nlen + xlen, data = buf.subarray(start, start + size);
    if (crc32(data) !== crc) throw new Error(`bad CRC for ${name}`);
    out.set(name, Buffer.from(data));
    i = start + size;
  }
  if (buf.readUInt32LE(i) !== 0x02014b50) throw new Error("no central directory where expected");
  return out;
}
