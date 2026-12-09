/**
 * 构建脚本：把 src/ 下的代码与 three.js（含 FBXLoader / OrbitControls）打包成一个 IIFE，
 * 连同 CSS 内联进单个 HTML：unitypackage-viewer.html。
 *
 *   node build.mjs            # 生成 unitypackage-viewer.html
 *   node build.mjs --dev      # 不压缩，便于调试
 *
 * 依赖来自现有工程 D:/project/alren/three/web/node_modules（three 0.185.1、esbuild 0.21.5），
 * 可用环境变量 THREE_WEB_DIR 指向其他目录。构建过程只读取该目录，不会修改它。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const THREE_WEB = process.env.THREE_WEB_DIR || 'D:/project/alren/three/web';
const NODE_MODULES = path.join(THREE_WEB, 'node_modules');

/**
 * 给 FBXLoader 打补丁（构建时在内存中进行，不改动原文件）：
 *  1) 生成动画前调用 FBXLoader.beforeAnimations(sceneGraph)，用于给重名节点去重；
 *  2) 动画轨道名使用场景节点的当前名字（去重后的名字），而不是 FBX 原始名字；
 *  3) 在 geometry.userData.fbxControlPoints 记录 FBX 控制点数（模型信息里的“顶点”）；
 *  4) ASCII FBX 6.x 不再直接报错，而是交给 FBXLoader.parseLegacyText（src/fbx6.js）转换成 FBXTree。
 * 任何一处匹配失败都会让构建报错，避免 three 升级后静默失效。
 */
export function patchFbxLoader(src) {
  const patches = [
    {
      find: '\t\tconst animations = new AnimationParser().parse();',
      replace: "\t\tif ( typeof FBXLoader.beforeAnimations === 'function' ) FBXLoader.beforeAnimations( sceneGraph );\n\t\tconst animations = new AnimationParser().parse();",
    },
    {
      find: 'if ( child.ID === rawModel.id ) {',
      replace: 'if ( child.ID === rawModel.id ) {\n\n\t\t\t\t\t\t\t\t\t\t\tnode.modelName = child.name;',
    },
    {
      // 3) 记录几何体的控制点数（FBX 中的顶点数；FBXLoader 生成的是按面展开的非索引几何体）
      find: '\t\tconst geoInfo = this.parseGeoNode( geoNode, skeleton );\n',
      replace: '\t\tconst geoInfo = this.parseGeoNode( geoNode, skeleton );\n\t\tgeo.userData.fbxControlPoints = geoInfo.vertexPositions ? geoInfo.vertexPositions.length / 3 : 0;\n',
    },
    {
      // 4) ASCII FBX 6.x：有转换器（FBXLoader.parseLegacyText，见 src/fbx6.js）时用它生成 FBXTree，不再报“版本不支持”
      find: '\t\t\tif ( getFbxVersion( FBXText ) < 7000 ) {',
      replace: "\t\t\tconst legacy = getFbxVersion( FBXText ) < 7000 && typeof FBXLoader.parseLegacyText === 'function';\n\n\t\t\tif ( getFbxVersion( FBXText ) < 7000 && ! legacy ) {",
    },
    {
      find: '\t\t\tfbxTree = new TextParser().parse( FBXText );',
      replace: '\t\t\tfbxTree = legacy ? FBXLoader.parseLegacyText( FBXText ) : new TextParser().parse( FBXText );',
    },
  ];
  let out = src;
  for (const p of patches) {
    const n = out.split(p.find).length - 1;
    if (n !== 1) throw new Error('FBXLoader 补丁匹配失败（期望 1 处，实际 ' + n + ' 处）：' + p.find);
    out = out.replace(p.find, p.replace);
  }
  return out;
}

const fbxPatchPlugin = {
  name: 'fbx-patch',
  setup(build) {
    build.onLoad({ filter: /[\\/]examples[\\/]jsm[\\/]loaders[\\/]FBXLoader\.js$/ }, async (args) => {
      const src = await fs.promises.readFile(args.path, 'utf8');
      return { contents: patchFbxLoader(src), loader: 'js', resolveDir: path.dirname(args.path) };
    });
  },
};

/** 防止内联脚本 / 样式中出现提前结束标签 */
function safeInline(code, tag) {
  return code.replace(new RegExp('</(' + tag + ')', 'gi'), '<\\/$1');
}

export async function build({ dev = false } = {}) {
  const require = createRequire(path.join(THREE_WEB, 'package.json'));
  const esbuild = require('esbuild');
  const threePkg = JSON.parse(fs.readFileSync(path.join(NODE_MODULES, 'three', 'package.json'), 'utf8'));
  const started = Date.now();
  const result = await esbuild.build({
    entryPoints: [path.join(HERE, 'src', 'main.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['chrome105', 'edge105', 'firefox115', 'safari16.4'],
    minify: !dev,
    sourcemap: false,
    write: false,
    charset: 'utf8',
    legalComments: 'eof',
    nodePaths: [NODE_MODULES],
    plugins: [fbxPatchPlugin],
    define: {
      __THREE_VERSION__: JSON.stringify(threePkg.version),
      __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
    },
    logLevel: 'warning',
  });
  const js = result.outputFiles[0].text;
  const css = fs.readFileSync(path.join(HERE, 'src', 'styles.css'), 'utf8');
  const template = fs.readFileSync(path.join(HERE, 'src', 'index.html'), 'utf8');
  if (!template.includes('/*__CSS__*/') || !template.includes('/*__JS__*/')) throw new Error('index.html 模板缺少占位符');
  const html = template
    .replace('/*__CSS__*/', () => safeInline(css, 'style'))
    .replace('/*__JS__*/', () => safeInline(js, 'script'));
  const outFile = path.join(HERE, 'unitypackage-viewer.html');
  fs.writeFileSync(outFile, html);
  const kb = (Buffer.byteLength(html) / 1024).toFixed(1);
  console.log('已生成 ' + outFile + '（' + kb + ' KB，three ' + threePkg.version + '，用时 ' + (Date.now() - started) + ' ms）');
  return { outFile, bytes: Buffer.byteLength(html) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  build({ dev: process.argv.includes('--dev') }).catch(err => {
    console.error(err);
    process.exit(1);
  });
}
