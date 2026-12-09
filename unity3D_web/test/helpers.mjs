/**
 * 测试辅助：在内存中构造 tar / gzip / unitypackage（全部是合成数据，不依赖任何真实资源包）。
 */

import zlib from 'node:zlib';

const enc = new TextEncoder();

export function bytes(x) {
  if (x instanceof Uint8Array) return x;
  return enc.encode(String(x));
}

function writeStr(buf, off, len, s) {
  const b = bytes(s);
  if (b.length > len) throw new Error('field too long: ' + s);
  buf.set(b, off);
}

function writeOctal(buf, off, len, n) {
  const s = n.toString(8).padStart(len - 1, '0');
  writeStr(buf, off, len, s + '\0');
}

/**
 * 生成一个 512 字节头部。
 * @param {{name:string, size?:number, type?:string, prefix?:string, gnu?:boolean, mode?:number, linkname?:string}} o
 */
export function tarHeader(o) {
  const h = new Uint8Array(512);
  writeStr(h, 0, 100, o.name);
  writeOctal(h, 100, 8, o.mode ?? 0o644);
  writeOctal(h, 108, 8, 0);
  writeOctal(h, 116, 8, 0);
  writeOctal(h, 124, 12, o.size ?? 0);
  writeOctal(h, 136, 12, 1700000000);
  h.fill(0x20, 148, 156);
  h[156] = (o.type ?? '0').charCodeAt(0);
  if (o.linkname) writeStr(h, 157, 100, o.linkname);
  if (o.gnu) {
    writeStr(h, 257, 8, 'ustar  \0');
  } else {
    writeStr(h, 257, 6, 'ustar\0');
    writeStr(h, 263, 2, '00');
  }
  if (o.prefix) writeStr(h, 345, 155, o.prefix);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  writeStr(h, 148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
  return h;
}

function pad(data) {
  const n = (512 - (data.length % 512)) % 512;
  return new Uint8Array(n);
}

/** pax 记录 "<len> key=value\n"（len 含自身位数） */
export function paxRecords(obj) {
  let out = '';
  for (const [k, v] of Object.entries(obj)) {
    const body = ' ' + k + '=' + v + '\n';
    const bodyLen = bytes(body).length;
    let len = bodyLen + 1;
    while (String(len).length + bodyLen !== len) len = String(len).length + bodyLen;
    out += len + body;
  }
  return bytes(out);
}

/**
 * 构造 tar 归档。
 * entries: {name, data?, type?, prefix?, gnu?, pax?:object, gnuLongName?:boolean, globalPax?:object}
 */
export function makeTar(entries, { trailer = true } = {}) {
  const parts = [];
  for (const e of entries) {
    if (e.globalPax) {
      const d = paxRecords(e.globalPax);
      parts.push(tarHeader({ name: 'pax_global_header', size: d.length, type: 'g' }), d, pad(d));
      continue;
    }
    const data = e.data == null ? new Uint8Array(0) : bytes(e.data);
    let name = e.name;
    if (e.pax) {
      const d = paxRecords(e.pax);
      parts.push(tarHeader({ name: 'PaxHeader/x', size: d.length, type: 'x' }), d, pad(d));
    }
    if (e.gnuLongName) {
      const d = bytes(e.name + '\0');
      parts.push(tarHeader({ name: '././@LongLink', size: d.length, type: 'L', gnu: true }), d, pad(d));
      name = e.name.slice(0, 99);
    }
    parts.push(tarHeader({ name, size: e.headerSize ?? data.length, type: e.type, prefix: e.prefix, gnu: e.gnu || e.gnuLongName }), data, pad(data));
  }
  if (trailer) parts.push(new Uint8Array(1024));
  return concat(parts);
}

export function concat(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** gzip，可选带 FEXTRA 字段（Unity 导出的包在 extra 里放了一段 JSON） */
export function gzip(data, { extra } = {}) {
  const gz = new Uint8Array(zlib.gzipSync(data));
  if (!extra) return gz;
  const x = bytes(extra);
  // 头部固定 10 字节：ID1 ID2 CM FLG MTIME(4) XFL OS
  const head = gz.slice(0, 10);
  head[3] |= 0x04; // FEXTRA
  const xlen = new Uint8Array([x.length & 0xff, x.length >> 8]);
  return concat([head, xlen, x, gz.subarray(10)]);
}

/** 把字节切成随机大小的块，返回 ReadableStream */
export function chunkedStream(data, { seed = 1, min = 1, max = 4096 } = {}) {
  let s = seed >>> 0 || 1;
  const rand = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  let pos = 0;
  return new ReadableStream({
    pull(c) {
      if (pos >= data.length) { c.close(); return; }
      const n = Math.max(min, Math.floor(min + rand() * (max - min + 1)));
      c.enqueue(data.slice(pos, pos + n));
      pos += n;
    },
  });
}

export function splitRandom(data, seed, maxChunk) {
  const out = [];
  let s = seed >>> 0 || 1;
  const rand = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  let pos = 0;
  while (pos < data.length) {
    const n = 1 + Math.floor(rand() * maxChunk);
    out.push(data.subarray(pos, pos + n));
    pos += n;
  }
  return out;
}

/** 生成一个最小的 unitypackage 条目集合 */
export function unityEntries(items) {
  const out = [];
  for (const it of items) {
    out.push({ name: it.guid + '/', type: '5' });
    if (it.asset != null) out.push({ name: it.guid + '/asset', data: it.asset });
    if (it.meta != null) out.push({ name: it.guid + '/asset.meta', data: it.meta });
    out.push({ name: it.guid + '/pathname', data: it.pathname });
    if (it.preview) out.push({ name: it.guid + '/preview.png', data: it.preview });
  }
  return out;
}

export async function collect(stream) {
  const r = stream.getReader();
  const parts = [];
  for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    parts.push(value);
  }
  return concat(parts);
}

/** 30 fps 一帧的 KTime */
export const FBX6_FRAME = 1539538600;
const K = FBX6_FRAME;

/** 合成 FBX 6.1：一个两根骨骼蒙皮的三角形网格 + 一段动画 */
export function sampleFbx6() {
  return `; FBX 6.1.0 project file
FBXHeaderExtension:  {
	FBXHeaderVersion: 1003
	FBXVersion: 6100
}
Definitions:  {
	Version: 100
	ObjectType: "Model" {
		Count: 3
	}
	ObjectType: "Material" {
		Count: 1
	}
	ObjectType: "Deformer" {
		Count: 3
	}
}
Objects:  {
	Model: "Model::Hips", "Limb" {
		Version: 232
		Properties60:  {
			Property: "RotationOrder", "enum", "",0
			Property: "PreRotation", "Vector3D", "",-90,0,0
			Property: "Lcl Translation", "Lcl Translation", "A+",0,100,0
			Property: "Lcl Rotation", "Lcl Rotation", "A+",0,0,0
			Property: "Lcl Scaling", "Lcl Scaling", "A+",1,1,1
		}
	}
	Model: "Model::Spine", "LimbNode" {
		Version: 232
		Properties60:  {
			Property: "Lcl Translation", "Lcl Translation", "A+",0,0,20
		}
	}
	Model: "Model::Body", "Mesh" {
		Version: 232
		Properties60:  {
			Property: "Lcl Translation", "Lcl Translation", "A+",0,0,0
		}
		Vertices: 0,100,0,10,100,0
                ,0,120,0
		PolygonVertexIndex: 0,1,-3
		LayerElementNormal: 0 {
			MappingInformationType: "ByPolygonVertex"
			ReferenceInformationType: "Direct"
			Normals: 0,0,1,0,0,1,0,0,1
		}
		LayerElementUV: 0 {
			MappingInformationType: "ByPolygonVertex"
			ReferenceInformationType: "Index"
			UV: 0,0,1,0,0,1
			UVIndex: 0,1,2
		}
		LayerElementMaterial: 0 {
			MappingInformationType: "AllSame"
			ReferenceInformationType: "IndexToDirect"
			Materials: 0
		}
	}
	Material: "Material::Skin", "" {
		Version: 102
		ShadingModel: "unknown"
		Properties60:  {
			Property: "Diffuse", "Vector3D", "",0.5,0.5,0.5
		}
	}
	Deformer: "Deformer::Skin Body", "Skin" {
		Version: 100
	}
	Deformer: "SubDeformer::Cluster Hips", "Cluster" {
		Indexes: 0,1
		Weights: 1,1
		Transform: 1,0,0,0,0,1,0,0,0,0,1,0,0,-100,0,1
		TransformLink: 1,0,0,0,0,1,0,0,0,0,1,0,0,100,0,1
	}
	Deformer: "SubDeformer::Cluster Spine", "Cluster" {
		Indexes: 2
		Weights: 1
		Transform: 1,0,0,0,0,1,0,0,0,0,1,0,0,-120,0,1
		TransformLink: 1,0,0,0,0,1,0,0,0,0,1,0,0,120,0,1
	}
	Pose: "Pose::BIND_POSES", "BindPose" {
		Type: "BindPose"
		NbPoseNodes: 2
		PoseNode:  {
			Node: "Model::Hips"
			Matrix: 1,0,0,0,0,1,0,0,0,0,1,0,0,100,0,1
		}
		PoseNode:  {
			Node: "Model::Spine"
			Matrix: 1,0,0,0,0,1,0,0,0,0,1,0,0,120,0,1
		}
	}
	GlobalSettings:  {
		Version: 1000
		Properties60:  {
			Property: "UpAxis", "int", "",1
			Property: "UnitScaleFactor", "double", "",2.54
			Property: "TimeMode", "enum", "",6
			Property: "DefaultCamera", "KString", "", "Producer Perspective"
		}
	}
}
Connections:  {
	Connect: "OO", "Model::Hips", "Model::Scene"
	Connect: "OO", "Model::Spine", "Model::Hips"
	Connect: "OO", "Model::Body", "Model::Scene"
	Connect: "OO", "Material::Skin", "Model::Body"
	Connect: "OO", "Texture::Diffuse", "Material::Skin"
	Connect: "OO", "Deformer::Skin Body", "Model::Body"
	Connect: "OO", "SubDeformer::Cluster Hips", "Deformer::Skin Body"
	Connect: "OO", "SubDeformer::Cluster Spine", "Deformer::Skin Body"
	Connect: "OO", "Model::Hips", "SubDeformer::Cluster Hips"
	Connect: "OO", "Model::Spine", "SubDeformer::Cluster Spine"
}
Takes:  {
	Current: "Take 001"
	Take: "Take 001" {
		FileName: "Take_001.tak"
		LocalTime: 0,${2 * K}
		Model: "Model::Hips" {
			Version: 1.1
			Channel: "Transform" {
				Channel: "T" {
					Channel: "X" {
						Default: 0
						KeyVer: 4005
						KeyCount: 1
						Key: 0,0,L
					}
					Channel: "Y" {
						Default: 100
						KeyVer: 4005
						KeyCount: 3
						Key: 0,100,U,a,n,${K},95.5,U,s,0.25,-0.5,n,${2 * K}
                                        ,90,U,s,0,0,a,0.333,0.333
					}
					Channel: "Z" {
						Default: 0
						KeyCount: 0
					}
				}
			}
		}
		Model: "Model::Spine" {
			Version: 1.1
			Channel: "Transform" {
				Channel: "R" {
					Channel: "Z" {
						KeyCount: 2
						Key: 0,0,C,n,${2 * K},45,L
					}
				}
				Channel: "Visibility" {
					KeyCount: 1
					Key: 0,1,C,n
				}
			}
		}
		Model: "Model::Missing" {
			Channel: "Transform" {
				Channel: "T" {
					Channel: "X" {
						KeyCount: 2
						Key: 0,0,L,${K},1,L
					}
				}
			}
		}
	}
}
Version5:  {
	Settings:  {
		FrameRate: "30"
	}
}
`;
}
