import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

/** Makes small PDFs for tests. Places are counted from the top left corner of an A4 page. */
export const PAGE = { width: 595, height: 842 };

export interface MadePage {
  /** What `line`, `odd` and `draw` return, one after the other. */
  content?: string;
  /** A picture that fills the page, as in a scan. */
  scan?: Scan;
  /** Fields and notes, as PDF objects. */
  annotations?: string[];
}

type Scan = 'flate' | 'fax';

interface LineOptions {
  size?: number;
  bold?: boolean;
  white?: boolean;
  /** Ends at `x` instead of starting there, as amounts do. The letters of numbers are all as wide. */
  right?: boolean;
}

const latin = (text: string) => `(${text.replace(/[\\()]/g, '\\$&')})`;
const digitsWidth = (text: string, size: number) =>
  [...text].reduce((sum, sign) => sum + (/[.,]/.test(sign) ? 0.278 : 0.556), 0) * size;

export function line(x: number, y: number, text: string, options: LineOptions = {}): string {
  const { size = 11, bold, white, right } = options;
  const left = right ? x - digitsWidth(text, size) : x;
  return `BT /${bold ? 'F2' : 'F1'} ${size} Tf ${white ? '1' : '0'} g ${left} ${PAGE.height - y} Td ${latin(text)} Tj ET\n`;
}

export const lines = (x: number, y: number, texts: string[], options: LineOptions = {}): string =>
  texts.map((text, i) => line(x, y + i * 1.25 * (options.size ?? 11), text, options)).join('');

/** Text in a font that only says by a table which letters its signs are. */
export function odd(x: number, y: number, text: string, size = 11): string {
  const codes = Buffer.from(text, 'utf16le').swap16().toString('hex');
  return `BT /F3 ${size} Tf ${x} ${PAGE.height - y} Td <${codes}> Tj ET\n`;
}

/** Japanese text in the encoding of old Windows programs. The font is not in the PDF. */
export const japanese = (x: number, y: number, shiftJis: string, size = 11): string =>
  `BT /F4 ${size} Tf ${x} ${PAGE.height - y} Td <${shiftJis}> Tj ET\n`;

const rect = (x: number, y: number, width: number, height: number) =>
  `/Rect [${x} ${PAGE.height - y - height} ${x + width} ${PAGE.height - y}]`;

export const textField = (x: number, y: number, name: string, value: string): string =>
  `<< /Type /Annot /Subtype /Widget /FT /Tx /T ${latin(name)} /V ${latin(value)} ${rect(x, y, 200, 16)} >>`;

export const checkBox = (x: number, y: number, name: string, checked: boolean): string =>
  `<< /Type /Annot /Subtype /Widget /FT /Btn /T ${latin(name)} /V /${checked ? 'Yes' : 'Off'} /AS /${checked ? 'Yes' : 'Off'} ` +
  `/AP << /N << /Yes 3 0 R /Off 3 0 R >> >> ${rect(x, y, 12, 12)} >>`;

export const note = (x: number, y: number, text: string): string =>
  `<< /Type /Annot /Subtype /Text /Contents ${latin(text)} ${rect(x, y, 20, 20)} >>`;

const FONT = '/Type /Font /Encoding /WinAnsiEncoding /Subtype /Type1 /BaseFont';
const SAME_CODES = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Same def /CMapType 2 def
1 begincodespacerange <0000> <ffff> endcodespacerange
2 beginbfrange <0000> <7fff> <0000> <8000> <ffff> <8000> endbfrange
endcmap end end`;
const cidFont = (name: string, encoding: string, ordering: string, more = '') =>
  `<< /Type /Font /Subtype /Type0 /BaseFont /${name} /Encoding /${encoding} ${more} /DescendantFonts [<< /Type /Font /Subtype /CIDFontType2 ` +
  `/BaseFont /${name} /CIDSystemInfo << /Registry (Adobe) /Ordering (${ordering}) /Supplement 0 >> /DW 1000 ` +
  `/FontDescriptor << /Type /FontDescriptor /FontName /${name} /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 >> >>] >>`;

/** A white page with a black bar from a quarter to three quarters of its width. */
function scanObject(kind: Scan): [string, Buffer] {
  const [width, height] = [64, 90];
  const facts = `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray`;
  if (kind === 'flate') {
    const row = Buffer.alloc(width, 255).fill(0, 16, 48);
    return [`${facts} /BitsPerComponent 8 /Filter /FlateDecode`, deflateSync(Buffer.concat(Array(height).fill(row)))];
  }
  // As a fax: 16 white and 32 black dots, then the rest and every other row as in the row above.
  const bits = `001${'101010'}${'000001101010'}1${'111'.repeat(height - 1)}`;
  const bytes = bits.match(/.{1,8}/g)!.map((byte) => parseInt(byte.padEnd(8, '0'), 2));
  return [
    `${facts} /BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns ${width} /Rows ${height} /EndOfBlock false >>`,
    Buffer.from(bytes),
  ];
}

const md5 = (...parts: Uint8Array[]) => createHash('md5').update(Buffer.concat(parts)).digest();
const PADDING = Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a', 'hex');
const padded = (password: string) => Buffer.concat([Buffer.from(password, 'latin1'), PADDING]).subarray(0, 32);

function rc4(key: Uint8Array, data: Uint8Array): Buffer {
  const box = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i += 1) {
    j = (j + box[i]! + key[i % key.length]!) % 256;
    [box[i], box[j]] = [box[j]!, box[i]!];
  }
  let [i, j] = [0, 0];
  return Buffer.from(data.map((byte) => {
    i = (i + 1) % 256;
    j = (j + box[i]!) % 256;
    [box[i], box[j]] = [box[j]!, box[i]!];
    return byte ^ box[(box[i]! + box[j]!) % 256]!;
  }));
}

export function makePdf(pages: MadePage[], { password }: { password?: string } = {}): Buffer {
  const id = Buffer.alloc(16, 7);
  const owner = rc4(md5(padded(password ?? '')).subarray(0, 5), padded(password ?? ''));
  const key = md5(padded(password ?? ''), owner, Buffer.from([0xff, 0xff, 0xff, 0xff]), id).subarray(0, 5);

  const objects: Buffer[] = [];
  const put = (body: string, stream?: Buffer): number => {
    const number = objects.length + 1;
    if (!stream) return objects.push(Buffer.from(body, 'latin1'));
    const own = md5(key, Buffer.from([number, number >> 8, 0, 0, 0])).subarray(0, 10);
    const data = password === undefined ? stream : rc4(own, stream);
    return objects.push(Buffer.concat([Buffer.from(`<< ${body} /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream')]));
  };
  const reserve = () => put('');
  const set = (number: number, body: string) => {
    objects[number - 1] = Buffer.from(body, 'latin1');
  };

  const catalog = reserve();
  const tree = reserve();
  put('/Type /XObject /Subtype /Form /BBox [0 0 12 12]', Buffer.from(' '));
  const table = put('', Buffer.from(SAME_CODES));
  const fonts = [
    `<< ${FONT} /Helvetica >>`,
    `<< ${FONT} /Helvetica-Bold >>`,
    cidFont('Odd', 'Identity-H', 'Identity', `/ToUnicode ${table} 0 R`),
    cidFont('MS-Gothic', '90ms-RKSJ-H', 'Japan1'),
  ].map((font, i) => `/F${i + 1} ${put(font)} 0 R`);

  const fields: number[] = [];
  const kids = pages.map(({ content = '', scan, annotations = [] }) => {
    const picture = scan ? put(...scanObject(scan)) : null;
    const drawn = picture ? `q ${PAGE.width} 0 0 ${PAGE.height} 0 0 cm /Scan Do Q\n${content}` : content;
    const stream = put('', Buffer.from(drawn, 'latin1'));
    const marks = annotations.map((annotation) => put(annotation));
    fields.push(...marks.filter((_, i) => annotations[i]!.includes('/Widget')));
    const resources = `/Font << ${fonts.join(' ')} >>${picture ? ` /XObject << /Scan ${picture} 0 R >>` : ''}`;
    return put(
      `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] /Contents ${stream} 0 R ` +
        `/Resources << ${resources} >> /Annots [${marks.map((mark) => `${mark} 0 R`).join(' ')}] >>`,
    );
  });
  set(tree, `<< /Type /Pages /Count ${kids.length} /Kids [${kids.map((kid) => `${kid} 0 R`).join(' ')}] >>`);
  set(catalog, `<< /Type /Catalog /Pages ${tree} 0 R /AcroForm << /Fields [${fields.map((field) => `${field} 0 R`).join(' ')}] >> >>`);
  const hex = (bytes: Uint8Array) => `<${Buffer.from(bytes).toString('hex')}>`;
  const lock =
    password === undefined
      ? ''
      : `/Encrypt ${put(`<< /Filter /Standard /V 1 /R 2 /P -1 /O ${hex(owner)} /U ${hex(rc4(key, PADDING))} >>`)} 0 R`;

  const parts = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let offset = parts[0]!.length;
  const offsets = objects.map((body, i) => {
    const part = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]);
    parts.push(part);
    offset += part.length;
    return offset - part.length;
  });
  const entries = offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('');
  parts.push(
    Buffer.from(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}` +
        `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R /ID [${hex(id)} ${hex(id)}] ${lock} >>\nstartxref\n${offset}\n%%EOF\n`,
    ),
  );
  return Buffer.concat(parts);
}
