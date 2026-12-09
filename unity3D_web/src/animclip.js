/**
 * Unity 动画片段（.anim，文本 YAML）摘要（纯函数）。
 *
 * .anim 有两类曲线：
 *   - 变换曲线（m_RotationCurves / m_PositionCurves / m_ScaleCurves / m_EulerCurves），按层级路径绑定到节点（Generic）；
 *   - 浮点曲线（m_FloatCurves），Humanoid 片段把全身姿态存成“肌肉”值（"Spine Front-Back"、"LeftHand.Index.1 Stretched"…）
 *     与根 / 手脚目标（RootT.x、LeftFootQ.w…），需要 Unity 的 Avatar 才能换算成骨骼旋转。
 * 动作文件可能有几十 MB，这里只用正则 / indexOf 统计，不构建曲线。
 */

const SECTIONS = [
  ['rotation', 'm_RotationCurves'],
  ['compressedRotation', 'm_CompressedRotationCurves'],
  ['euler', 'm_EulerCurves'],
  ['position', 'm_PositionCurves'],
  ['scale', 'm_ScaleCurves'],
  ['float', 'm_FloatCurves'],
  ['pptr', 'm_PPtrCurves'],
];

/** Humanoid 肌肉 / 目标曲线的属性名 */
const HUMAN_ATTR = /^(?:(?:Root|Motion|LeftFoot|RightFoot|LeftHand|RightHand)[TQ]\.[xyzw]|.+ (?:Front-Back|Down-Up|Left-Right|In-Out|Twist Left-Right|Twist In-Out|Stretch|Close)|(?:Left|Right)Hand\.\w+\.(?:\d Stretched|Spread))$/;

/**
 * @param {string} text .anim 文件内容
 * @returns {{name:string, legacy:boolean, compressed:boolean, sampleRate:number|null, start:number|null, stop:number|null,
 *   duration:number|null, loop:boolean, curves:Object<string,number>, transformCurves:number, humanCurves:number,
 *   humanoid:boolean, paths:string[]}}
 */
export function parseAnimClipSummary(text) {
  const t = String(text || '');
  const one = (re) => { const m = t.match(re); return m ? m[1].trim() : null; };
  const num = (re) => { const v = one(re); return v == null || v === '' ? null : Number(v); };
  const out = {
    name: one(/^ {2}m_Name:(.*)$/m) || '',
    legacy: num(/^ {2}m_Legacy:\s*(\S+)/m) === 1,
    compressed: num(/^ {2}m_Compressed:\s*(\S+)/m) === 1,
    sampleRate: num(/^ {2}m_SampleRate:\s*(\S+)/m),
    start: num(/^ {4}m_StartTime:\s*(\S+)/m),
    stop: num(/^ {4}m_StopTime:\s*(\S+)/m),
    duration: null,
    loop: num(/^ {4}m_LoopTime:\s*(\S+)/m) === 1,
    curves: {},
    transformCurves: 0,
    humanCurves: 0,
    humanoid: false,
    paths: [],
  };
  if (out.start != null && out.stop != null && out.stop >= out.start) out.duration = out.stop - out.start;

  // 各曲线段的起点（顶层键，缩进 2）
  const starts = [];
  for (const [key, field] of SECTIONS) {
    const i = t.indexOf('\n  ' + field + ':');
    if (i >= 0) starts.push({ key, i });
  }
  starts.sort((a, b) => a.i - b.i);
  const paths = new Set();
  for (let k = 0; k < starts.length; k++) {
    const { key, i } = starts[k];
    const end = k + 1 < starts.length ? starts[k + 1].i : t.length;
    let n = 0;
    // 每条曲线都有且只有一个 "    path:"（缩进 4）
    for (let p = t.indexOf('\n    path:', i); p >= 0 && p < end; p = t.indexOf('\n    path:', p + 1)) {
      n++;
      if (key !== 'float' && key !== 'pptr' && paths.size < 2000) {
        const e = t.indexOf('\n', p + 1);
        paths.add(t.slice(p + 10, e < 0 ? undefined : e).trim());
      }
    }
    out.curves[key] = n;
    if (key === 'float') {
      const re = /^ {4}attribute:\s*(.*)$/gm;
      re.lastIndex = i;
      for (let m; (m = re.exec(t)) && m.index < end;) if (HUMAN_ATTR.test(m[1].trim())) out.humanCurves++;
    }
  }
  out.transformCurves = (out.curves.rotation || 0) + (out.curves.compressedRotation || 0) + (out.curves.euler || 0) + (out.curves.position || 0) + (out.curves.scale || 0);
  out.humanoid = out.humanCurves > 0;
  out.paths = [...paths];
  return out;
}
