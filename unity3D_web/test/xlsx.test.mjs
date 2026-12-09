/**
 * “导出表格”：.xlsx 生成（xlsx.js）、表格内容（cliptable.js）、只读文件头尾的 FBX 摘要（readFbxInfoBlob）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildXlsx, zipStore, crc32, xmlText, columnName, sheetName } from '../src/xlsx.js';
import { clipTiming, clipRow, clipWorkbook, CLIP_COLUMNS, fbxVersionLabel, exportFileName } from '../src/cliptable.js';
import { readFbxInfoBlob, readFbxInfo } from '../src/fbxinfo.js';
import { sampleFbx6 } from './helpers.mjs';

const dec = new TextDecoder();

/** 读取“仅存储”的 ZIP：返回 名字 → 内容，并校验 CRC 与中央目录 */
function unzipStored(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = bytes.length - 22;
  assert.equal(dv.getUint32(eocd, true), 0x06054b50, '应以中央目录结束记录收尾');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const files = new Map();
  for (let i = 0; i < count; i++) {
    assert.equal(dv.getUint32(p, true), 0x02014b50);
    const crc = dv.getUint32(p + 16, true);
    const size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const off = dv.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    assert.equal(dv.getUint32(off, true), 0x04034b50);
    assert.equal(dv.getUint16(off + 8, true), 0, '仅存储');
    const data = bytes.subarray(off + 30 + dv.getUint16(off + 26, true), off + 30 + dv.getUint16(off + 26, true) + size);
    assert.equal(crc32(data), crc, name + ' 的 CRC');
    files.set(name, dec.decode(data));
    p += 46 + nameLen;
  }
  return files;
}

/** 简单的 XML 良构检查：标签成对嵌套、属性值有引号、没有未转义的 & */
function assertWellFormed(xml, name) {
  const body = xml.replace(/^<\?xml[^>]*\?>\s*/, '');
  assert.ok(!/&(?!(amp|lt|gt|quot|apos|#\d+);)/.test(body), name + ' 含未转义的 &');
  const stack = [];
  const re = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+="[^"<]*")*)\s*(\/?)>|</g;
  let m;
  let last = 0;
  while ((m = re.exec(body))) {
    assert.ok(m[2], name + ' 有无法解析的标签：' + body.slice(m.index, m.index + 40));
    assert.ok(!body.slice(last, m.index).includes('>'), name + ' 文本中有裸露的 >');
    last = re.lastIndex;
    if (m[4]) continue;
    if (m[1]) assert.equal(stack.pop(), m[2], name + ' 标签不配对：' + m[2]);
    else stack.push(m[2]);
  }
  assert.deepEqual(stack, [], name + ' 有未闭合的标签');
}

test('xlsx 工具函数：列名、XML 转义与非法字符、工作表名', () => {
  assert.deepEqual([0, 25, 26, 27, 51, 52, 701, 702].map(columnName), ['A', 'Z', 'AA', 'AB', 'AZ', 'BA', 'ZZ', 'AAA']);
  assert.equal(xmlText('a<b>&"c"'), 'a&lt;b&gt;&amp;&quot;c&quot;');
  assert.equal(xmlText('x\u0001y\u0008z\tw￿'), 'xyz\tw');
  assert.equal(xmlText('\uD800孤立'), '孤立');
  assert.equal(xmlText('😀'), '😀');
  assert.equal(xmlText('a'.repeat(40000)).length, 32767);
  const used = new Set();
  assert.equal(sheetName('动画/片段[1]', used), '动画_片段_1_');
  assert.equal(sheetName('动画/片段[1]', used), '动画_片段_1__2');
  assert.equal(sheetName('x'.repeat(40), used).length, 31);
  assert.equal(sheetName('', used), 'Sheet');
});

test('zipStore：CRC32 与目录结构', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  const z = zipStore([{ name: 'a.txt', data: new TextEncoder().encode('hello') }, { name: '目录/b.xml', data: new Uint8Array(0) }], new Date(2026, 9, 15, 12, 30, 10));
  const files = unzipStored(z);
  assert.deepEqual([...files.keys()], ['a.txt', '目录/b.xml']);
  assert.equal(files.get('a.txt'), 'hello');
});

test('buildXlsx：工作簿结构、单元格类型、样式、冻结表头与自动筛选；包内字符串不会破坏 XML', () => {
  const evil = 'Hero<script>&"\u0002\'=SUM(A1)';
  const bytes = buildXlsx([
    { name: '动画片段', columns: [{ header: '序号', style: 'int', width: 6 }, { header: '名称' }, { header: '时长', style: 'dec3' }], rows: [[1, evil, 1.5], [2, ' 前后空格 ', null], [3, '', NaN]], filter: true },
    { name: "模型'信息", columns: [{ header: '项目' }, { header: '内容', style: 'wrap' }], rows: [['资源包', 'x.unitypackage']] },
  ]);
  const files = unzipStored(bytes);
  assert.deepEqual([...files.keys()], ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml']);
  for (const [name, xml] of files) assertWellFormed(xml, name);
  const wb = files.get('xl/workbook.xml');
  assert.ok(wb.includes('<sheet name="动画片段" sheetId="1" r:id="rId1"/>'));
  assert.ok(wb.includes('<sheet name="模型\'信息" sheetId="2" r:id="rId2"/>'));
  assert.ok(wb.includes('<definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">\'动画片段\'!$A$1:$C$4</definedName>'));
  const s1 = files.get('xl/worksheets/sheet1.xml');
  assert.ok(s1.includes('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'));
  assert.ok(s1.includes('<autoFilter ref="A1:C4"/>'));
  assert.ok(s1.includes('<c r="A1" s="1" t="inlineStr"><is><t>序号</t></is></c>'), '表头加粗');
  assert.ok(s1.includes('<c r="A2" s="2"><v>1</v></c>'), '整数');
  assert.ok(s1.includes('<c r="C2" s="3"><v>1.5</v></c>'), '三位小数');
  assert.ok(s1.includes('<t>Hero&lt;script&gt;&amp;&quot;\'=SUM(A1)</t>'), '字符串原样作为文本（不是公式）');
  assert.ok(!s1.includes('<f>'));
  assert.ok(s1.includes('<t xml:space="preserve"> 前后空格 </t>'));
  assert.ok(!s1.includes('r="C3"') && !s1.includes('r="B4"') && !s1.includes('r="C4"'), '空值 / NaN 不写单元格');
  assert.ok(files.get('xl/worksheets/sheet2.xml').includes('<c r="B2" s="5" t="inlineStr">'), '自动换行样式');
  assert.throws(() => buildXlsx([]), /至少需要一个工作表/);
});

test('clipTiming：已解析 > Unity 导入设置（起止帧）> 文件时间范围', () => {
  assert.deepEqual(clipTiming({ metaClip: { firstFrame: 38, lastFrame: 102 }, info: { fps: 60, timeSpan: [0, 2] } }),
    { fps: 60, firstFrame: 38, lastFrame: 102, duration: 64 / 60, frames: 64, basis: 'Unity 导入设置' });
  assert.deepEqual(clipTiming({ info: { fps: 30, timeSpan: [0, 2] } }),
    { fps: 30, firstFrame: 0, lastFrame: 60, duration: 2, frames: 60, basis: '文件时间范围' });
  // 起止帧无效（Unity 用整个 take）→ 文件时间范围
  assert.equal(clipTiming({ metaClip: { firstFrame: 0, lastFrame: 0 }, info: { fps: 30, timeSpan: [0, 1] } }).basis, '文件时间范围');
  const loaded = clipTiming({ loaded: { duration: 1.0666, fps: 60 }, metaClip: { firstFrame: 38, lastFrame: 102 }, info: { fps: 30 } });
  assert.equal(loaded.basis, '已解析动画');
  assert.equal(loaded.fps, 60);
  assert.equal(loaded.frames, 64);
  assert.equal(loaded.firstFrame, 38);
  assert.deepEqual(clipTiming({}), { fps: 30, firstFrame: null, lastFrame: null, duration: null, frames: null, basis: '' });
});

test('clipRow / clipWorkbook / 版本标签 / 文件名', () => {
  assert.equal(fbxVersionLabel({ format: 'binary', version: 7400 }), '7.4（二进制）');
  assert.equal(fbxVersionLabel({ format: 'ascii', version: 6100 }), '6.1（ASCII）');
  assert.equal(fbxVersionLabel(null), '未知');
  assert.equal(exportFileName('Forest:Bunny/"A"'), 'Forest_Bunny__A_-动画列表.xlsx');
  assert.equal(exportFileName(''), '模型-动画列表.xlsx');
  const c = {
    name: 'Walk', loop: true, source: 'skeleton', timing: clipTiming({ metaClip: { firstFrame: 38, lastFrame: 102 }, info: { fps: 60 } }),
    rootMotion: '有（root，预览时已去除）', tracks: '197 / 197',
    file: { name: 'Walk.fbx', path: 'Assets/A/Walk.fbx', size: 2048, guid: 'abc' },
    fbxInfo: { format: 'binary', version: 7700 }, takeName: 'Take 001', animationType: 2, animPath: 'Assets/A/Walk.anim',
  };
  const row = clipRow(c, 3);
  assert.equal(row.length, CLIP_COLUMNS.length);
  assert.deepEqual(row, [3, 'Walk', 1.067, 64, 60, 38, 102, '是', 'Unity 导入设置', '有（root，预览时已去除）', '197 / 197', '按骨骼名自动匹配',
    'Walk.fbx', '7.7（二进制）', 'Take 001', 'Generic', 'Assets/A/Walk.anim', 2, 'Assets/A/Walk.fbx', 'abc']);
  const sheets = clipWorkbook({ clips: [c], info: [['资源包', 'p.unitypackage'], null] });
  assert.deepEqual(sheets.map(s => s.name), ['动画片段', '模型信息']);
  assert.equal(sheets[0].filter, true);
  assert.deepEqual(sheets[1].rows, [['资源包', 'p.unitypackage']]);
  // 能生成文件
  assert.ok(buildXlsx(sheets).length > 1000);
});

test('readFbxInfoBlob：FBX 6.x 从文件尾的 Version5.Settings 取帧率与时间轴', async () => {
  // GlobalSettings 推到 256 KB 之后（真实的 6.x 动作文件里它在对象段末尾）
  const text = sampleFbx6().replace('Objects:  {', 'Objects:  {\n' + ('\t; ' + 'x'.repeat(100) + '\n').repeat(3000))
    .replace('\t\tFrameRate: "30"', '\t\tFrameRate: "24"\n\t\tTimeLineStartTime: 0\n\t\tTimeLineStopTime: 92372316000')
    .replace('\t\t\tProperty: "TimeMode", "enum", "",6\n', '');
  const info = await readFbxInfoBlob(new Blob([text]));
  assert.equal(info.format, 'ascii');
  assert.equal(info.version, 6100);
  assert.equal(info.fps, 24);
  assert.deepEqual(info.timeSpan, [0, 2]);
  // 小文件：等同 readFbxInfo
  const small = new TextEncoder().encode(sampleFbx6());
  assert.deepEqual(await readFbxInfoBlob(new Blob([small])), readFbxInfo(small));
});
