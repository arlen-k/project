/**
 * 极简 .xlsx 生成（纯函数，不依赖第三方库）：多个工作表、表头加粗并冻结、自动筛选、列宽、数字格式。
 *
 * .xlsx 是一个 ZIP，里面是几份 OOXML（SpreadsheetML）文件。字符串用“内联字符串”（inlineStr）写入单元格，
 * 不会被当成公式；ZIP 用“仅存储”方式（不压缩），表格很小，没必要压缩。
 * 包内的路径、名字等都是不可信数据：一律做 XML 转义，并去掉 XML 1.0 不允许的控制字符。
 */

const enc = new TextEncoder();

/* ------------------------------------------------------------------ */
/* XML                                                                 */
/* ------------------------------------------------------------------ */

const MAX_CELL_TEXT = 32767; // Excel 单元格文本上限

/** XML 转义，并去掉 XML 1.0 不允许的字符（控制字符、孤立代理项、U+FFFE/FFFF） */
export function xmlText(s) {
  let t = String(s ?? '');
  if (t.length > MAX_CELL_TEXT) t = t.slice(0, MAX_CELL_TEXT);
  t = t.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
  return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 列号（0 起）→ A、B、…、Z、AA… */
export function columnName(i) {
  let s = '';
  let n = i + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** 工作表名：最长 31 字符，不能含 []:*?/\，不能为空、不能重名 */
export function sheetName(name, used) {
  let s = String(name || 'Sheet').replace(/[[\]:*?/\\]/g, '_').replace(/^'+|'+$/g, '').slice(0, 31) || 'Sheet';
  let k = 2;
  const base = s;
  while (used.has(s.toLowerCase())) s = base.slice(0, 31 - String(k).length - 1) + '_' + (k++);
  used.add(s.toLowerCase());
  return s;
}

// 样式（cellXfs 的下标）
const STYLE = { text: 0, header: 1, int: 2, dec3: 3, dec2: 4, wrap: 5 };

const STYLES_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
  + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
  + '<numFmts count="2"><numFmt numFmtId="164" formatCode="0.000"/><numFmt numFmtId="165" formatCode="0.00"/></numFmts>'
  + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font>'
  + '<font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>'
  + '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
  + '<fill><patternFill patternType="solid"><fgColor rgb="FFDDEBE4"/><bgColor indexed="64"/></patternFill></fill></fills>'
  + '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>'
  + '<border><left/><right/><top/><bottom style="thin"><color rgb="FF8AA597"/></bottom><diagonal/></border></borders>'
  + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + '<cellXfs count="6">'
  + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
  + '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>'
  + '<xf numFmtId="1" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
  + '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
  + '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
  + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf>'
  + '</cellXfs>'
  + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
  + '</styleSheet>';

function cellXml(ref, v, style) {
  if (v === null || v === undefined || v === '') return '';
  const s = style ? ' s="' + style + '"' : '';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return '';
    return '<c r="' + ref + '"' + s + '><v>' + v + '</v></c>';
  }
  const t = xmlText(v);
  const space = /^\s|\s$/.test(t) ? ' xml:space="preserve"' : '';
  return '<c r="' + ref + '"' + s + ' t="inlineStr"><is><t' + space + '>' + t + '</t></is></c>';
}

/**
 * @param {{columns:{header:string, width?:number, style?:'text'|'int'|'dec3'|'dec2'|'wrap'}[], rows:any[][], filter?:boolean}} sheet
 */
function sheetXml(sheet) {
  const cols = sheet.columns;
  const out = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'];
  out.push('<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>');
  out.push('<sheetFormatPr defaultRowHeight="15"/>');
  out.push('<cols>' + cols.map((c, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + (c.width || 12) + '" customWidth="1"/>').join('') + '</cols>');
  out.push('<sheetData>');
  out.push('<row r="1">' + cols.map((c, i) => cellXml(columnName(i) + '1', c.header, STYLE.header)).join('') + '</row>');
  sheet.rows.forEach((row, r) => {
    const n = r + 2;
    out.push('<row r="' + n + '">' + row.map((v, i) => cellXml(columnName(i) + n, v, STYLE[(cols[i] && cols[i].style) || 'text'])).join('') + '</row>');
  });
  out.push('</sheetData>');
  if (sheet.filter && cols.length) out.push('<autoFilter ref="' + filterRef(sheet) + '"/>');
  out.push('</worksheet>');
  return out.join('');
}

function filterRef(sheet) {
  return 'A1:' + columnName(sheet.columns.length - 1) + (sheet.rows.length + 1);
}

/* ------------------------------------------------------------------ */
/* ZIP（仅存储）                                                       */
/* ------------------------------------------------------------------ */

let crcTable = null;
export function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * @param {{name:string, data:Uint8Array}[]} files
 * @param {Date} [date]
 */
export function zipStore(files, date = new Date()) {
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const dosDate = ((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // 解压所需版本 2.0
    lv.setUint16(6, 0x0800, true); // 文件名为 UTF-8
    lv.setUint16(8, 0, true); // 仅存储
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, f.data.length, true);
    lv.setUint32(22, f.data.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    parts.push(local, f.data);

    const cd = new Uint8Array(46 + name.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, f.data.length, true);
    cv.setUint32(24, f.data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    cd.set(name, 46);
    central.push(cd);
    offset += local.length + f.data.length;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of all) { out.set(p, o); o += p.length; }
  return out;
}

/* ------------------------------------------------------------------ */
/* 工作簿                                                              */
/* ------------------------------------------------------------------ */

/**
 * 生成 .xlsx。
 * @param {{name:string, columns:{header:string, width?:number, style?:string}[], rows:any[][], filter?:boolean}[]} sheets
 *   rows 中的值：number 写成数字，其余转成文本；null / undefined / '' 为空单元格
 * @param {{date?:Date}} [opts]
 * @returns {Uint8Array}
 */
export function buildXlsx(sheets, opts = {}) {
  if (!sheets.length) throw new Error('至少需要一个工作表');
  const used = new Set();
  const names = sheets.map(s => sheetName(s.name, used));
  const sheetEntries = sheets.map((s, i) => ({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: enc.encode(sheetXml(s)) }));
  const defined = sheets.map((s, i) => (s.filter && s.columns.length
    ? '<definedName name="_xlnm._FilterDatabase" localSheetId="' + i + '" hidden="1">\'' + xmlText(names[i].replace(/'/g, "''")) + '\'!'
      + filterRef(s).replace(/([A-Z]+)(\d+)/g, '$$$1$$$2') + '</definedName>'
    : '')).join('');
  const workbook = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<bookViews><workbookView/></bookViews><sheets>'
    + names.map((n, i) => '<sheet name="' + xmlText(n) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('')
    + '</sheets>' + (defined ? '<definedNames>' + defined + '</definedNames>' : '') + '</workbook>';
  const wbRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + names.map((n, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('')
    + '<Relationship Id="rId' + (names.length + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    + '</Relationships>';
  const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '</Relationships>';
  const types = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + names.map((n, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('')
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + '</Types>';
  return zipStore([
    { name: '[Content_Types].xml', data: enc.encode(types) },
    { name: '_rels/.rels', data: enc.encode(rootRels) },
    { name: 'xl/workbook.xml', data: enc.encode(workbook) },
    { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(wbRels) },
    { name: 'xl/styles.xml', data: enc.encode(STYLES_XML) },
    ...sheetEntries,
  ], opts.date);
}

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
