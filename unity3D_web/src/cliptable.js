/**
 * “导出表格”的内容（纯函数）：把模型的动画片段整理成工作表（列定义 + 行），交给 xlsx.js 生成文件。
 *
 * 时长与帧数尽量不解析整个动画文件：
 *   - 播放过（已解析）的片段：用实际时长，并给出绑定轨道数和根运动；
 *   - 其余片段：按 Unity 导入设置（.meta 的 clipAnimations 起止帧）和文件帧率计算，与 Unity 里的片段一致；
 *   - 没有导入设置的片段：用文件里的时间范围（整个 take）。
 */

export const ANIMATION_TYPES = { 0: '无', 1: 'Legacy', 2: 'Generic', 3: 'Humanoid' };
export const CLIP_SOURCES = { own: '模型文件自带', name: '按文件名（模型@片段）', skeleton: '按骨骼名自动匹配' };

/** FBX 版本标签：7400 + 二进制 → "7.4（二进制）" */
export function fbxVersionLabel(info) {
  if (!info || info.format === 'unknown' || !info.format) return '未知';
  const v = info.version;
  const num = v ? (Math.floor(v / 1000) + '.' + Math.floor((v % 1000) / 100)) : '?';
  return num + '（' + (info.format === 'binary' ? '二进制' : 'ASCII') + '）';
}

/**
 * 片段的帧率、起止帧、时长与依据。
 * @param {{loaded?:{duration:number, fps?:number}|null, metaClip?:{firstFrame:number,lastFrame:number}|null,
 *   info?:{fps?:number, timeSpan?:[number,number]|null}|null}} o
 * @returns {{fps:number, firstFrame:number|null, lastFrame:number|null, duration:number|null, frames:number|null, basis:string}}
 */
export function clipTiming({ loaded = null, metaClip = null, info = null }) {
  const fps = (loaded && loaded.fps) || (info && info.fps) || 30;
  let first = null;
  let last = null;
  let duration = null;
  let basis = '';
  if (metaClip && Number.isFinite(metaClip.firstFrame) && Number.isFinite(metaClip.lastFrame) && metaClip.lastFrame > metaClip.firstFrame) {
    first = metaClip.firstFrame;
    last = metaClip.lastFrame;
    duration = (last - first) / fps;
    basis = 'Unity 导入设置';
  } else if (info && info.timeSpan) {
    const [t0, t1] = info.timeSpan;
    duration = Math.max(0, t1 - t0);
    first = Math.round(t0 * fps);
    last = Math.round(t1 * fps);
    basis = '文件时间范围';
  }
  if (loaded && Number.isFinite(loaded.duration)) {
    duration = loaded.duration;
    basis = '已解析动画';
  }
  return { fps, firstFrame: first, lastFrame: last, duration, frames: duration != null ? Math.round(duration * fps) : null, basis };
}

export const CLIP_COLUMNS = [
  { header: '序号', width: 6, style: 'int' },
  { header: '动画名称', width: 30 },
  { header: '时长（秒）', width: 11, style: 'dec3' },
  { header: '帧数', width: 8, style: 'int' },
  { header: '帧率（fps）', width: 10 },
  { header: '起始帧', width: 8, style: 'int' },
  { header: '结束帧', width: 8, style: 'int' },
  { header: '循环', width: 6 },
  { header: '时长依据', width: 15 },
  { header: '根运动（播放过才有）', width: 22 },
  { header: '绑定轨道（播放过才有）', width: 22 },
  { header: '匹配方式', width: 20 },
  { header: '文件名', width: 34 },
  { header: 'FBX 版本', width: 14 },
  { header: 'Take', width: 14 },
  { header: '导入类型', width: 11 },
  { header: '对应 .anim', width: 40 },
  { header: '文件大小（KB）', width: 13, style: 'dec2' },
  { header: '文件路径', width: 70 },
  { header: 'GUID', width: 34 },
];

/**
 * @param {object} c 片段数据：{name, loop, source, timing (clipTiming 的结果), rootMotion?, tracks?, file:{name,path,size,guid},
 *   fbxInfo, takeName?, animationType?, animPath?}
 * @param {number} index 从 1 开始
 */
export function clipRow(c, index) {
  const t = c.timing || {};
  return [
    index,
    c.name,
    t.duration != null ? Math.round(t.duration * 1000) / 1000 : null,
    t.frames,
    t.fps != null ? Math.round(t.fps * 1000) / 1000 : null,
    t.firstFrame,
    t.lastFrame,
    c.loop ? '是' : '否',
    t.basis || '',
    c.rootMotion || '',
    c.tracks || '',
    CLIP_SOURCES[c.source] || c.source || '',
    c.file.name,
    fbxVersionLabel(c.fbxInfo),
    c.takeName || '',
    c.animationType != null ? (ANIMATION_TYPES[c.animationType] || String(c.animationType)) : '',
    c.animPath || '',
    Math.round((c.file.size || 0) / 1024 * 100) / 100,
    c.file.path,
    c.file.guid,
  ];
}

/**
 * 工作簿内容：“动画片段”（每个片段一行）与“模型信息”（键值）。
 * @param {{clips:object[], info:[string, any][]}} data
 */
export function clipWorkbook(data) {
  return [
    { name: '动画片段', columns: CLIP_COLUMNS, rows: data.clips.map((c, i) => clipRow(c, i + 1)), filter: true },
    { name: '模型信息', columns: [{ header: '项目', width: 16 }, { header: '内容', width: 90, style: 'wrap' }], rows: data.info.filter(Boolean).map(([k, v]) => [k, v]) },
  ];
}

/** 导出文件名：去掉文件系统不允许的字符 */
export function exportFileName(base) {
  const s = String(base || '模型').replace(/[\\/:*?"<>|\x00-\x1F]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || '模型';
  return s + '-动画列表.xlsx';
}
