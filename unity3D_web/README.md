# Unity 资源包预览（unitypackage-viewer）

一个**离线、单文件**的网页工具，用来在浏览器里直接预览 Unity 的 `.unitypackage` 资源包：
模型、预制体（自动套用 Unity 材质与贴图）、动画片段（包括只有骨骼的动作包）、**粒子特效（在浏览器里模拟并播放）**、PNG / PSD 贴图、材质参数、PDF 说明书等。

- 交付物只有一个文件：`unitypackage-viewer.html`（约 940 KB，three.js 已内联）
- 文件只在本机浏览器里解压、解析，**不上传、不发起任何网络请求**（页面自带 CSP，禁止外部连接）
- 双击 HTML（`file://`）即可使用，不需要服务器、不需要联网

## 使用方法

1. 双击打开 `unitypackage-viewer.html`（推荐新版 Chrome / Edge）。
2. 把 `.unitypackage` 文件**拖到页面任意位置**，或点右上角「打开 .unitypackage」选择文件。
3. 加载时显示进度（已读取 MB / 百分比 / 已解压 MB / 条目数），可随时「取消」。
   167 MB 的资源包在普通电脑上约 1～2 秒完成。
4. 加载完成后：
   - 左上「模型合集」卡片：每个角色（基础模型 + 颜色变体 + 动画），点击即可预览；
   - 「特效」卡片：包内所有含粒子系统的预制体，点击即在 3D 视图中播放（特效包打开后自动播放第一个）；
   - 左侧资源树：按文件夹分组，带类型徽标和 Unity 缩略图，可搜索（多个关键词用空格分隔）和按类型筛选；
   - 中间舞台：3D 视图或贴图 / 文本等 2D 视图；
   - 右侧检视面板：详细信息、颜色变体按钮、材质列表、动画片段列表；“动画片段”标题旁的「导出表格」把当前模型的动画列表导出为 Excel 表格（.xlsx）。

3D 视图操作：左键旋转、右键或 Shift+左键平移、滚轮缩放、空格播放/暂停；工具栏有「重置视角 / 网格 / 线框 / 骨骼」。
播放特效时工具栏另有「泛光」（Bloom 后处理）和「移动」（移动预览），播放条有「从头播放」、时间轴拖动、速度和循环；
检视面板列出每个粒子系统（取消勾选可单独隐藏，便于查看各层效果）、用到的模块和材质。

## 功能

| 资源 | 预览方式 |
| --- | --- |
| 预制体 `.prefab` | 读取 SkinnedMeshRenderer / MeshRenderer+MeshFilter 引用的 FBX，按 `m_Materials` 顺序（= 子网格顺序）套用 `.mat` 材质；支持多渲染器、PrefabInstance 材质覆盖、嵌套预制体 |
| 模型 `.fbx` | three.js FBXLoader 解析（二进制 / ASCII 7.x；ASCII 6.x 先由 `fbx6.js` 转换，见下）；按 `.meta` 的 globalScale / useFileScale 换算成 Unity 单位；裸 FBX 借用同合集第一个变体的材质，否则用同文件夹材质或中性材质 |
| 动画 `<模型>@<片段>.fbx` | 列出合集的全部动画文件；片段名、起止帧、是否循环取自 `.meta` 的 `clipAnimations`（没有时用文件名和整个 take，是否循环按片段名猜测：名字含 Idle / Walk / Run / Fly 等视为循环），按文件帧率换算；首次点击时解析并缓存；播放 / 暂停、速度、循环、时间轴拖动；「原地播放」去掉根运动：对循环片段和名字含 W Root / Root Motion 的片段，若根骨骼首尾帧的水平净位移超过模型尺寸的 2%，按时间线性扣除水平漂移（保留上下起伏和摆动；跳跃类片段的根运动是纯竖直的，保持原样）；加载失败的片段显示「失败」标记，不影响其它片段 |
| 骨骼动画（动作包） | 只有骨骼和动画、没有网格的 FBX（如 `Idle.fbx`、`S_Attack1.fbx`），以及 `<模型>@<片段>` 但包内没有同名模型的动画，按**骨骼名**自动挂到同一套骨架的模型上：加载时轻量扫描每个 FBX 的对象统计和节点名（不完整解析），宿主取含网格、有蒙皮或被预制体使用的模型；多个模型都匹配时依次比较共同骨骼数、匹配比例、被预制体使用的次数、路径远近。挂上去的动画和 `@` 命名的一样出现在合集卡片和动画片段列表里（片段多于 12 个时可筛选），点击即在模型上播放。包内没有同骨架的模型时，用骨骼生成一个“骨架小人”（蒙皮网格，随动画运动）显示动作，选中即播放 |
| ASCII FBX 6.x | 3ds Max 等导出的旧格式（常见于动作包）：`fbx6.js` 把文本解析成节点树，再按 FBXLoader 对 7.x 文件产生的结构重建（对象改用数字 id、网格拆出 Geometry、Skin 改连到 Geometry、`Takes` 段的关键帧转成 AnimationStack / Layer / CurveNode / Curve），交给 FBXLoader 的后续流程；支持网格、蒙皮、绑定姿态、材质槽和变换动画（贴图、摄像机、灯光、形变忽略） |
| Unity 动画 `.anim` | 显示类型（Humanoid 肌肉动画 / Generic / Legacy）、时长、帧率、循环和曲线数。Humanoid 片段需要 Unity 的 Avatar 才能换算成骨骼旋转，不直接执行；包内有同名的 FBX 动作时（动作包常同时提供两者），改为在模型上播放那个 FBX，检视面板注明 |
| 导出表格 | 「导出表格」生成 `<合集名>-动画列表.xlsx`，两个工作表：**动画片段**（序号、名称、时长、帧数、帧率、起止帧、循环、时长依据、根运动、绑定轨道、匹配方式、文件名、FBX 版本、Take、导入类型、对应 .anim、文件大小、路径、GUID；表头冻结、可筛选）和**模型信息**（资源包、模型文件、FBX 版本与帧率、导入类型、变体、顶点 / 三角面、骨骼、尺寸、片段数、总时长等）。时长和帧数按 `.meta` 的起止帧与文件帧率计算（只读各动画文件的开头，ASCII 6.x 再读结尾），与 Unity 里的片段一致；播放过的片段用解析后的实际时长，并给出根运动与绑定轨道。上千个片段约 1 秒。文件由浏览器本地生成并保存，不上传 |
| 材质 `.mat` | 材质球预览（Standard → MeshStandardMaterial：_MainTex、_Color、_EmissionMap/_EmissionColor（_EMISSION 开启时）、_BumpMap、_Mode 渲染模式与 _Cutoff、_Metallic、_Glossiness）；列出贴图槽、颜色色块、数值、关键字和使用它的预制体 |
| 贴图 PNG / JPG / GIF / BMP / WebP | 浏览器原生解码；显示分辨率；棋盘格背景显示透明；RGBA / RGB / Alpha 通道切换；适应窗口 / 1:1 |
| 贴图 PSD | 自带解码器读取合成图（Image Data 段，RAW / RLE，8/16/32 位，RGB / 灰度 / CMYK / 索引色），显示通道数、压缩方式、图层信息；带合成透明度（图层数为负）的文件会像 Unity 一样去掉 Photoshop 的白色杂边 |
| 贴图 TGA | 自带解码器（无压缩 / RLE，8～32 位） |
| 粒子特效预制体 | 在浏览器里模拟 Unity 粒子系统（Shuriken）并实时播放，见下方“粒子特效”。包含粒子系统、但带蒙皮网格的角色预制体仍按模型显示（粒子不播放）；没有 WebGL 时只列出材质与贴图 |
| PDF | 在新标签页中用浏览器自带阅读器打开（本地 blob 链接） |
| `.controller` / `.unity` / `.asset` 等 | 显示导入设置（asset.meta）和文本内容（截断到 512 KB）；控制器列出状态与对应动画，场景统计组件 |
| 音频 | `<audio>` 播放（wav / mp3 / ogg 等浏览器支持的格式） |

### 粒子特效

- **层级**：完整解析预制体的 GameObject / Transform 树（`unityyaml.js` 把 Unity YAML 解析成对象树，`prefabtree.js` 组装层级），支持嵌套预制体：读取源预制体并套用 `m_Modifications`（任意属性路径，包括 Transform、激活状态、粒子模块参数、材质引用）与 `m_RemovedComponents`，外层新增的子物体 / 组件按 stripped 对象挂到实例里；未激活的物体不显示。
- **模拟**（`particles.js`，纯 JS，Node 可测）：Main（时长 / 循环 / 预热 / 延迟 / 寿命 / 速度 / 3D 大小 / 3D 旋转 / 翻转旋转 / 起始颜色 / 重力 / 局部或世界模拟空间 / 缩放模式 / 最大粒子数）、Emission（随时间、按移动距离、Burst 的次数 / 间隔 / 概率）、Shape（球 / 半球 / 锥（底面 / 体积）/ 盒（体积 / 表面 / 边）/ 圆 / 边 / 圆环 / 矩形，位置 / 旋转 / 缩放、半径厚度、弧度模式、随机方向、球面化、随机位置）、Velocity（线速度 / 轨道 / 径向 / 速度倍率）、Limit Velocity（限速阻尼、阻力）、Force、Color（按寿命 / 按速度）、Size（按寿命 / 按速度，分轴）、Rotation（按寿命 / 按速度）、Noise（值噪声近似）、Texture Sheet Animation（网格模式）、Custom Data（向量 / 颜色）、Sub Emitters（出生 / 死亡 / 手动触发）、Trails（粒子拖尾）。MinMaxCurve / MinMaxGradient 的全部模式与 AnimationCurve（Hermite、阶跃、权重切线）都按 Unity 的规则求值。模拟按固定步长 1/60 秒推进，播放与拖动时间轴得到同样的结果（跳转 = 从头重新模拟）。
- **渲染**（`vfx.js`）：Billboard（View / World / Local / Facing / Velocity 对齐）、Stretched（贴图 U 轴沿速度方向，粒子在头部，长度 = 大小 × Length Scale + 速度 × Speed Scale）、水平 / 垂直 Billboard、Mesh 粒子（包内 FBX 网格或 Unity 内置网格，同样支持各种对齐；View 对齐时网格随相机转动）都用实例化绘制，朝向在顶点着色器中计算；拖尾每帧生成面向相机的条带；Pivot、Flip、Max Particle Size、排序模式（距离 / 新旧）、Sorting Order / Sorting Fudge、渲染队列都参与绘制顺序。预制体里的 MeshRenderer 一并显示（角色替身胶囊等），TrailRenderer 按物体的移动轨迹生成拖尾。
- **材质**（`vfxmaterial.js`）：MasterMagicFX 的 UberParticles（Shader Graph）按其节点图还原——主贴图 UV 滚动 / 偏移 / 重复、扭曲噪声（Shader Graph 的 Simple Noise 与 Gradient Noise）、两层遮罩溶解、渐变贴图（LUT）、边缘渐隐（Fresnel）、亮度叠加；CustomData 按渲染器的顶点流（`m_VertexStreams`）打包进 TEXCOORD，与 Unity 一致（例如 Custom1.x = 亮度、Custom1.w = 遮罩溶解进度）。其它粒子 / 无光照着色器按“主贴图 × 颜色 × 顶点色”近似。混合方式取自材质的 `_SrcBlend` / `_DstBlend` / `_ZWrite` / `_Cull`。贴图的 Alpha Source（无 / 贴图自带 / 来自灰度）按导入设置处理。
- **画面**：特效视图用 HDR（半精度浮点）缓冲区线性混合，经泛光（近似演示场景的 Bloom）后输出，不做色调映射（与演示场景的 Post Processing 设置一致）。默认相机从侧前上方看（沿 X 排开的示例预制体从正面看），按整条时间线的粒子分布（3%～97% 分位数）取景。
- **时间线**：长度 = 各系统“延迟 + 最后一次发射 + 最长寿命”的最大值（只在开头 Burst 一次的系统不按很长的 duration 计）；含循环系统时循环播放保持连续，否则到终点后从头开始。
- **移动预览**：子弹拖尾类预制体（含 TrailRenderer，或只按移动距离发射）默认打开：整个特效沿根物体的 +Z 以 15 单位/秒移动，相机跟随；工具栏「移动」可对任何特效开关。
- **脚本**：包内的 BillBoardParticles（每帧让物体朝向相机）与 SubEmitterByTime（定时触发子发射器）按原逻辑执行；其它 MonoBehaviour 不执行（MLaser 等编辑器脚本的结果已经保存在预制体里）。
- 坐标约定：模拟在 Unity 坐标（左手）中进行，渲染时把 X 取反转换到 three.js，与 FBX 模型的显示方式一致（画面不是镜像）。

其它细节：

- 解包是流式的：`file.stream()` → `DecompressionStream('gzip')` → 自写的增量 tar 解析器（任意分块边界、ustar prefix、pax `x`/`g` 头、GNU `L`/`K` 长名、base-256 大小），每个文件保存为独立 Blob，不会拼成一个巨大的 ArrayBuffer。
- `pathname` 只取第一行并去掉空白（兼容追加 `00` 行和 CRLF 的导出工具）。
- 不是资源包、gzip 损坏、文件被截断时给出中文错误；截断的包会显示已解析的部分并提示。
- FBX 里记录的外部贴图路径（常是作者电脑上的绝对路径）一律忽略，从不尝试加载；材质完全来自 Unity 的 `.mat`。
- 切换模型 / 材质 / 颜色变体时释放几何体、材质和 WebGL 贴图：旧变体的材质等新材质全部挂到网格上之后才释放，场景里的网格从不引用已释放的材质；阴影通道使用不引用贴图的深度材质，避免 three 的共享深度材质把已释放的贴图重新上传（显存泄漏）。
- 贴图缓存按字节预算淘汰（2D 解码结果 128 MB、WebGL 位图 192 MB），正被 3D 视图使用的贴图不会被淘汰；切到 2D 视图（贴图、PDF、文本…）时 3D 视图暂停渲染和动画，回到 3D 后继续播放。
- 模型信息里的「顶点」是 FBX 控制点数（建模软件里的顶点数），括号里是按 UV / 法线拆分后的顶点数（≈ Unity 导入后的顶点数）。
- 模型首次播放片段时会按动作范围自动取景（飞行、倒地等动作不会出画），手动调过相机后不再自动调整。
- 骨骼扫描（`fbxscan.js`）尽量少读：二进制动作文件只读开头 256 KB（Definitions 和 Model 对象都在动画曲线之前）；ASCII 文件读到 Connections 段为止；不含网格的 ASCII 文件先读开头 64 KB 得到“骨架签名”，同一签名只完整扫描一次。能按 `<模型>@<片段>` 归类的动画不扫描。实测 964 个 ASCII 6.1 动作文件的包扫描约 0.4 秒。

## 安全

- 资源包内容只当作数据：所有字符串（路径名、材质名、YAML 文本……）都通过 `textContent` / 属性写入，从不拼接 `innerHTML`，精心构造的路径名无法注入标记；不对包内任何内容做 `eval`。
- 页面 CSP：`default-src 'none'`，脚本 / 样式只允许内联，图片只允许 `blob:` / `data:`，`connect-src 'self' blob:`，禁止 iframe、表单提交和 `<base>`。
- 不使用任何 CDN、字体或外部资源。

## 局限

- 粒子特效是在浏览器里按 Unity 的模块规则重新模拟的，随机数与 Unity 不同，噪声为近似实现，画面细节会有差别；不模拟碰撞、触发器、灯光模块、外部力、继承速度、深度渐隐（`_DEPTHFADE`）；Texture Sheet 只支持网格（Grid）模式；LineRenderer、Light 组件不显示。
- 着色器：UberParticles 按节点图还原，其它 Shader Graph / 自定义着色器按常见属性名近似（模型材质近似成 PBR，粒子材质为“贴图 × 颜色 × 顶点色”）。
- 带蒙皮网格的角色预制体里的粒子系统不在模型视图中播放；包内脚本只执行 BillBoardParticles 与 SubEmitterByTime。
- 只预览 FBX 模型；OBJ / DAE / .blend 等不支持；二进制 FBX 6.x 不支持（ASCII 6.x 支持）。
- 动画按节点名 / 层级路径绑定，适用于同一骨架（骨骼名相同）的动画；不做 Humanoid（Avatar 肌肉）跨骨架重定向，骨骼命名不同的角色之间不能互套动作；`.anim` 文件不直接执行（有同名 FBX 动作时播放它），Animator 状态机不执行（只列出状态）。
- 预制体引用多个模型文件时（例如角色和单独的武器 FBX）只显示主模型。
- PSD 只读取合成图（需要保存时开启“最大兼容”，Unity 导入用的也是它），不解析图层；16/32 位转为 8 位显示。
- EXR / HDR / DDS / TIFF 贴图不预览；`.unity` 场景不渲染。
- 整个资源包以 Blob 形式保存在浏览器内存中（浏览器可能换出到磁盘），超大资源包（数 GB）受内存限制。
- `?url=` 加载方式只适合通过本地服务器访问页面时使用（受 CSP 限制只能访问同源地址）；双击打开时请用拖放 / 选择文件。
- 浏览器要求：Chrome / Edge 105+、Firefox 121+、Safari 16.4+（需要 DecompressionStream、ImageBitmap、WebGL 2）。

## 目录结构

```
unitypackage-viewer.html   交付物（构建生成，单文件）
build.mjs                  构建脚本（esbuild → IIFE，内联 CSS/JS）
serve.py                   本地测试服务器（只监听 127.0.0.1）
src/
  index.html  styles.css   页面模板与样式
  main.js  app.js          入口、应用主体、测试 API
  tar.js  package.js       增量 tar 解析、流式读取 unitypackage（纯函数，Node 可测）
  unity.js                 Unity YAML：引用、预制体、材质、.meta、clipAnimations、控制器（纯函数）
  psd.js  tga.js  imageinfo.js   贴图解码与格式嗅探（纯函数）
  fbxinfo.js               FBX 版本 / 帧率 / 单位扫描、片段帧号 → 秒（纯函数）
  fbxscan.js               FBX 轻量扫描：对象统计、节点名、模型 / 骨骼动画分类、骨架匹配度（纯函数）
  fbx6.js                  ASCII FBX 6.x → FBXLoader 的 FBXTree（纯函数）
  animclip.js              Unity .anim 摘要：Humanoid / Generic、时长、曲线统计（纯函数）
  cliptable.js  xlsx.js    导出表格：动画列表的行与列（纯函数）、极简 .xlsx 生成（仅存储的 ZIP + SpreadsheetML，纯函数）
  analyze.js               模型合集：基础模型 + 变体 + 动画（按名字或骨骼名）+ 特效（纯函数）
  unityyaml.js             Unity YAML → 对象树（纯函数）
  prefabtree.js            预制体层级：嵌套预制体、属性覆盖、stripped 对象（纯函数）
  particles.js             粒子系统模拟：曲线 / 渐变求值、各模块、发射与形状、子发射器、拖尾、时间线（纯函数）
  vfx.js  vfxmaterial.js   特效播放（three.js）：实例化粒子、条带拖尾、TrailRenderer、移动预览；UberParticles 着色器
  fbx.js  materials.js  textures.js  viewer3d.js   three.js 相关
  ui-sidebar.js  ui-panels.js  dom.js              界面
test/                      Node 单元测试（合成数据，不依赖任何真实资源包，见“测试”）
```

## 重新构建

依赖直接取自现有工程 `D:/project/alren/three/web/node_modules`（three 0.185.1、esbuild 0.21.5），构建过程只读取、不修改该目录：

```bat
cd D:\project\alren\tools\unitypackage-viewer
node build.mjs          :: 生成 unitypackage-viewer.html（压缩）
node build.mjs --dev    :: 不压缩，便于调试
```

可用环境变量 `THREE_WEB_DIR` 指向其他包含 `node_modules/three` 与 `node_modules/esbuild` 的目录（该目录不存在时，可在任意目录 `npm install three@0.185.1 esbuild@0.21.5` 后指向它）。
构建时会在内存中给 FBXLoader 打四个小补丁（同名节点去重，防止动画轨道互相覆盖；记录几何体的 FBX 控制点数；ASCII FBX 6.x 交给 `fbx6.js` 转换），补丁匹配失败会让构建报错。

## 测试

单元测试（Node 22+，无需安装依赖），以下三种写法等价：

```bat
cd D:\project\alren\tools\unitypackage-viewer
node --test test/
npm test
node --test "test/*.test.mjs"
:: 可选：用真实资源包做只读集成测试
set UPV_PACKAGE=F:\BaiduNetdiskDownload\unity3D\Forest Creatures Pack_V1.5.unitypackage
node --test "test/package.test.mjs"
```

| 测试文件 | 内容 |
| --- | --- |
| `tar.test.mjs` | 增量 tar：任意分块（逐字节 / 随机）、ustar prefix、pax `x`/`g`、GNU `L`/`K`、base-256、校验和 / 截断错误 |
| `package.test.mjs` | gzip(FEXTRA)+tar 资源包、`pathname` 规范化、非资源包中文错误、截断、取消；设置 `UPV_PACKAGE` 时读取真实包 |
| `unity.test.mjs` | Unity YAML 引用、预制体渲染器 / 材质顺序 / Animator / 粒子、材质（v2/v3 写法）、`.meta`（缩放、clipAnimations、贴图导入）、控制器 |
| `psd.test.mjs` | PSD 合成图（RAW / RLE、3～5 通道、灰度、合成透明度的白色杂边还原、错误输入）、TGA、图片嗅探 |
| `textures.test.mjs` | 贴图缓存的字节预算 LRU（淘汰顺序、跳过使用中 / 未完成的项、失败结果保留） |
| `fbxinfo.test.mjs` | FBX 版本 / 帧率 / 单位扫描（含 6.x 的 `Property:` 行）、片段帧号 → 秒、模型合集分析 |
| `fbxscan.test.mjs` | FBX 轻量扫描（二进制 / ASCII 7.x / 6.x、只读开头与读整个文件结果一致、骨架签名复用）、按骨骼名把动作文件挂到模型上（宿主选择、带网格的动作文件）、`.anim` 对应的 FBX、`.anim` 摘要 |
| `xlsx.test.mjs` | 导出表格：.xlsx 结构（ZIP / CRC、XML 良构、单元格类型与样式、冻结表头、自动筛选、包内字符串转义）、片段时长依据（已解析 / 导入设置 / 文件时间范围）、行内容、只读文件头尾的 FBX 摘要 |
| `fbx6.test.mjs` | ASCII FBX 6.x：分词、续行、关键帧（L / C / U 各种附加项与 KeyCount 校验）、转换后的 FBXTree（id、Geometry、Skin 连接、绑定姿态、动画对象与连接） |
| `particles.test.mjs` | Unity YAML 对象树（标量规则：长 fileID / 十六进制串 / 形似科学计数法的 guid、行内映射、Unity 风格列表、折行）、预制体层级（嵌套预制体的属性覆盖 / 移除组件 / stripped 引用 / 激活状态、属性路径、XOR fileID）、曲线 / MinMax / 渐变求值、欧拉角顺序、粒子模拟（Burst 与发射速率、循环、重力、限速、轨道半径不漂移、锥形 / 球形发射、自定义数据、序列帧、按距离发射、死亡子发射器、跳转与连续播放一致）、顶点流打包 |
| `fbx.test.mjs` | FBXLoader 构建补丁、FBX 6.x 经 FBXLoader 端到端解析（蒙皮、绑定姿态、动画）、骨架小人、动画重新绑定（同名节点）、子片段截取、原地播放（模型空间阈值）、顶点计数（位置 / 合并后 / 缓冲区）。需要 three 依赖目录，找不到时自动跳过 |

`test/index.js` 只是让 `node --test test/` 这种写法也能运行全部测试的入口。

浏览器测试：用本地服务器提供页面和资源包，再用 `?url=` 自动加载：

```bat
py serve.py "F:\BaiduNetdiskDownload\unity3D\Forest Creatures Pack_V1.5.unitypackage" 8765
:: 打开 http://127.0.0.1:8765/?url=/pkg.unitypackage
```

`serve.py` 只用 Python 标准库、只监听 127.0.0.1：`/` 返回 HTML，`/pkg.unitypackage` 返回命令行给出的文件（带 Content-Length）。端口可写成第二个参数或 `--port 8765`。

### 测试 API：`window.__upv`

页面加载后挂在 `window.__upv` 上（冻结对象），供自动化测试（如 CDP `Runtime.evaluate`）使用。返回 Promise 的方法可以直接 `await`。

| 方法 | 说明 |
| --- | --- |
| `state()` | `{phase, fileName, totalBytes, readBytes, unpackedBytes, entries, assets, previews, groups, kinds, warning, loadMs, selected, view, busy, webgl, errors[]}`；`phase` 为 `idle` / `loading` / `ready` / `error` / `cancelled`（后两者 `assets` 为 0、`kinds` 为 `{}`） |
| `loadUrl(url)` / `loadFile(file)` | 加载资源包，完成后 resolve 为 `state()` |
| `cancel()` | 取消正在进行的加载 |
| `list(filter?)` | 资源列表 `[{path, guid, kind, ext, size, hasPreview, role}]`（`role`：FBX 的用途 `mesh` / `anim` / `other`，其它资源为 `null`）；`filter` 可为路径子串，或 `{kind, ext, q, limit}`（`kind` 如 `model` / `anim` / `prefab` / `material` / `texture` / `folder`） |
| `groups()` | 模型合集 `[{name, base, variants[], variantLabels[], clips, skeletonClips（按骨骼名挂上的动画数）, vfx[]}]` |
| `select(q)` | 选择资源（完整路径、guid、路径结尾、文件名或不带扩展名的名字），resolve 为 `{ok, view, path, error?}`；`view` 为 `model` / `material` / `texture` / `vfx`（特效：WebGL 可用时为实时播放）/ `pdf` / `folder` / `text` / `binary` / `audio` / `empty` / `unsupported` / `error` |
| `view()` | 当前视图类型 |
| `model()` | 当前模型 `{path, fbx, meshes, vertices（FBX 控制点数）, renderVertices（按全部顶点属性合并后的数量 ≈ Unity 顶点数）, gpuVertices（非索引缓冲区顶点数 = 3 × 三角面）, triangles, bones, materialSlots, materials:[{name, guid, hasMap, mapLoaded, color, transparent, alphaTest, emissive, emissiveMap, neutral, errors[]}], size:[x,y,z]（Unity 单位）, unityScale, hiddenMeshes, fps, group, particleSystems, figure（是否以骨架小人显示）}`，没有模型时为 `null` |
| `clips()` | 当前模型的动画片段 `[{name, file, frames, duration, loop, status（idle/loading/ready/error）, source（name：按文件名归入 / skeleton：按骨骼名 / own：模型自带）, error, tracks, current, rootMotionStripped, rootMotion}]` |
| `exportTable(opts?)` | 生成当前模型的动画表格但不下载，resolve 为 `{ok, fileName, size, sheets:[{name, header[], rows[][]}], base64?}`；`opts.base64` 为真时附带文件内容，`opts.download` 为真时同时下载 |
| `animClip()` | 当前选中的 `.anim` 摘要 `{path, playing（实际播放的同名 FBX，没有时为 null）, name, humanoid, legacy, duration, sampleRate, loop, curves, transformCurves, humanCurves}`，没有选中 `.anim` 时为 `null` |
| `play(name, opts?)` | 播放片段（名字精确 / 忽略大小写 / 前缀 / 包含匹配），resolve 为 `{ok, name, duration, loop, inPlace}` 或 `{ok:false, error}`；`opts` 可含 `{loop, paused}` |
| `pause()` / `resume()` / `seek(秒)` / `setSpeed(倍数)` / `setLoop(bool)` / `setInPlace(bool)` | 播放控制，返回与 `time()` 相同的对象 |
| `time()` | `{time, duration, playing, speed, loop, clip, inPlace}`（显示 2D 视图时动画暂停推进，`time` 不变）；播放特效时另有 `particles`（当前粒子数），`pause` / `resume` / `seek` / `setSpeed` / `setLoop` 控制特效 |
| `variants()` / `selectVariant(序号或标签)` | 当前合集的颜色变体列表 / 切换 |
| `texture()` | 当前贴图 `{path, guid, width, height, format, hasAlpha, info}` |
| `material()` | 当前材质报告（着色器、渲染模式、贴图是否加载、颜色、错误等） |
| `errors()` | 错误日志 `[{time, where, message}]`（每次打开新资源包时清空） |
| `memory()` | 资源占用 `{gl:{geometries, textures}（three 的 renderer.info.memory）, textureCache:{decoded, decodedBytes, gl, glBytes}, materials:{current, retired}}`，用于检查切换模型 / 变体后 WebGL 贴图是否回到基线 |
| `snapshot()` | 3D 视图截图（PNG data URL） |
| `frame()` | 重新自动取景 |
| `effects()` | 可播放的特效预制体路径列表（`state().effects` 为数量） |
| `effect()` | 当前特效 `{path, systems, subEmitters, looping, length, modules, render, statics, trailRenderers, motion, wantsMotion, scripts[], unsupported, warnings[], errors[], nested, time, systemsInfo:[{name, path, render, align, particles, looping, duration, subEmitter, material, uber, keywords[], trails, error}], trailRenderersInfo[], textures, bounds:{min, max}, bloom}`，没有显示特效时为 `null` |
| `restart()` / `setBloom(bool)` / `setMotion(bool)` | 特效从头播放 / 泛光开关 / 移动预览开关 |
| `showSystem(名字或路径, bool)` | 显示 / 隐藏单个粒子系统，返回匹配的系统数 |
| `camera(方向)` | 按 Unity 的方向观察当前特效：`front`（相机在 -Z）/ `back` / `left` / `right` / `top` / `bottom`，其它值恢复默认取景 |
