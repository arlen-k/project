/**
 * 图片格式嗅探与头部信息（纯函数）。
 */

const PNG_COLOR_TYPES = { 0: '灰度', 2: 'RGB', 3: '索引色', 4: '灰度 + Alpha', 6: 'RGBA' };

/** 根据魔数判断图片格式 */
export function sniffImage(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 4 && bytes[0] === 0x38 && bytes[1] === 0x42 && bytes[2] === 0x50 && bytes[3] === 0x53) return 'psd';
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'gif';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) return 'webp';
  if (bytes.length >= 4 && bytes[0] === 0x44 && bytes[1] === 0x44 && bytes[2] === 0x53 && bytes[3] === 0x20) return 'dds';
  if (bytes.length >= 4 && bytes[0] === 0x76 && bytes[1] === 0x2f && bytes[2] === 0x31 && bytes[3] === 0x01) return 'exr';
  if (bytes.length >= 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a) || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[3] === 0x2a))) return 'tiff';
  return null;
}

/**
 * PNG 头部信息
 * @returns {{width:number,height:number,bitDepth:number,colorType:number,colorTypeName:string,interlace:boolean,hasAlpha:boolean}|null}
 */
export function pngInfo(bytes) {
  if (sniffImage(bytes) !== 'png' || bytes.length < 33) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = dv.getUint32(16);
  const height = dv.getUint32(20);
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  const interlace = bytes[28] === 1;
  let hasAlpha = colorType === 4 || colorType === 6;
  // 查找 tRNS 块（位于 IDAT 之前）
  let p = 8;
  while (!hasAlpha && p + 8 <= bytes.length) {
    const len = dv.getUint32(p);
    const type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    if (type === 'tRNS') hasAlpha = true;
    if (type === 'IDAT' || type === 'IEND') break;
    p += 12 + len;
  }
  return { width, height, bitDepth, colorType, colorTypeName: PNG_COLOR_TYPES[colorType] || String(colorType), interlace, hasAlpha };
}
