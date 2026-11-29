import { deleteModelAllInfoInCache, hasModelInCache } from '@mlc-ai/web-llm'
import { ChevronDown, CircleAlert, CircleCheck, Download, HardDrive, LoaderCircle, Trash2, Zap } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { Engine } from '../hooks/useEngine'
import type { Capabilities } from '../lib/capabilities'
import { BACKEND_LABEL, type BackendKind } from '../lib/llm/types'
import {
  ORT_WEBGPU_MODELS,
  RECOMMENDED_WEBLLM,
  WASM_MODELS,
  allLLMRecords,
  buildAppConfig,
  findOnnxModel,
  findRecord,
  formatSize,
  resolveModelForDevice,
  shortName,
  supportsThinkingToggle,
} from '../lib/models'
import { ASR_MODELS, type AsrLanguage } from '../lib/asr-models'
import { hfHost } from '../lib/hf'
import { deleteOpfsWhere, isOnnxCached, isOnnxWeightOf, listOpfsCache, type CachedFile } from '../lib/opfs-cache'
import { isModelCached } from '../lib/model-cache'
import { forgetLastModel, updateSettings, useSettings, type BackendPref, type Settings } from '../lib/settings'
import { ModelDownload } from './ModelDownload'
import { Badge, Field, ProgressBar, Section, Segmented, btnDanger, btnGhost, btnPrimary, inputCls } from './ui'

/**
 * 「自动」模式：有 WebGPU → ORT GPU（默认主引擎）；没有 → CPU。
 * WebLLM 只在手动选择时使用：它在部分显卡上（如 RTX 5070 + 驱动 610.88）会输出乱码。
 */
export function effectiveBackend(pref: BackendPref, caps: Capabilities | null): BackendKind {
  if (pref !== 'auto') return pref
  return caps && !caps.webgpu ? 'wasm' : 'ort-webgpu'
}

export function selectedModelFor(kind: BackendKind, s: Settings, hasF16: boolean): string {
  if (kind === 'webllm') return resolveModelForDevice(s.webllmModel, hasF16)
  return kind === 'ort-webgpu' ? s.ortModel : s.wasmModel
}


interface Option {
  id: string
  note: string
  size?: string
}

export function ModelPanel({
  caps,
  engine,
  kind,
  webllmBroken,
  busy,
  onLoad,
}: {
  caps: Capabilities | null
  engine: Engine
  kind: BackendKind
  webllmBroken: boolean
  /** 正在生成回答：加载 / 卸载 / 删除缓存都会销毁正在用的模型，暂时禁用 */
  busy: boolean
  onLoad: () => void
}) {
  const s = useSettings()
  const hasF16 = caps?.shaderF16 ?? true
  const [showAll, setShowAll] = useState(false)
  // cached：完整且来自当前下载源，可以直接离线加载（显示「已缓存」）
  // hasFiles：本地有这个模型的任何权重文件（包括没下完的、另一个下载源的），用来显示删除按钮
  const [cached, setCached] = useState<Record<string, boolean>>({})
  const [hasFiles, setHasFiles] = useState<Record<string, boolean>>({})
  /** 本地缓存里的全部文件，「下载地址 / 导入」里用来标出哪些文件已经有了 */
  const [opfsFiles, setOpfsFiles] = useState<CachedFile[]>([])
  /** 展开了「下载地址 / 导入」的模型 */
  const [expanded, setExpanded] = useState<string | null>(null)
  const { state } = engine
  const loading = state.status === 'loading'
  const device = kind === 'wasm' ? 'wasm' : 'webgpu'

  const options: Option[] = useMemo(() => {
    if (kind !== 'webllm') {
      return (kind === 'ort-webgpu' ? ORT_WEBGPU_MODELS : WASM_MODELS).map((m) => ({
        id: m.id,
        note: m.note,
        size: `下载 ${formatSize(m.sizeMB)}`,
      }))
    }
    const rec = RECOMMENDED_WEBLLM.map((m) => ({ ...m, id: resolveModelForDevice(m.id, hasF16) })).filter((m) => findRecord(m.id))
    if (!showAll) return rec
    const seen = new Set(rec.map((r) => r.id))
    return [
      ...rec,
      ...allLLMRecords()
        .filter((r) => !seen.has(r.model_id) && (hasF16 || !r.model_id.includes('q4f16')))
        .map((r) => ({ id: r.model_id, note: '' })),
    ]
  }, [kind, showAll, hasF16])

  const refreshCache = useCallback(async () => {
    const out: Record<string, boolean> = {}
    const any: Record<string, boolean> = {}
    if (kind === 'webllm') {
      // web-llm 的删除函数只按当前下载源删，两种状态一致
      const cfg = buildAppConfig(s.useMirror)
      await Promise.all(options.map(async (m) => (out[m.id] = any[m.id] = await hasModelInCache(m.id, cfg).catch(() => false))))
    } else {
      // 「已缓存」只认当前下载源下载的、且主文件和外部数据分片都完整的缓存；
      // 删除按钮则只要有任何权重文件就显示，删除时两个下载源的副本一起删
      const files = await listOpfsCache()
      setOpfsFiles(files)
      const host = hfHost(s.useMirror)
      for (const m of options) {
        const dtype = findOnnxModel(m.id, device)?.dtype ?? 'q4f16'
        out[m.id] = isOnnxCached(files, host, m.id, dtype, findOnnxModel(m.id, device)?.dataFiles)
        any[m.id] = files.some((f) => isOnnxWeightOf(f.key, m.id, dtype))
      }
    }
    setCached(out)
    setHasFiles(any)
  }, [kind, device, s.useMirror, options])

  useEffect(() => {
    refreshCache()
  }, [refreshCache, state.status])

  // 「上次的模型」现在能不能自动加载：用于开关下方的说明文字
  const [lastCached, setLastCached] = useState<boolean | null>(null)
  const last = s.lastModel
  useEffect(() => {
    if (!last) return setLastCached(null)
    const id = last.kind === 'webllm' ? resolveModelForDevice(last.id, hasF16) : last.id
    let alive = true
    isModelCached(last.kind, id, s.useMirror).then((ok) => alive && setLastCached(ok))
    return () => {
      alive = false
    }
  }, [last, s.useMirror, hasF16, state.status, cached])

  const removeCache = async (id: string) => {
    if (!confirm(`删除「${shortName(id)}」的本地缓存？下次加载需要重新下载。`)) return
    // 同一个 ONNX 模型 id 在 ORT GPU（q4f16）和 CPU（q4）下是两套文件，必须后端也一致才算「正在运行的那个」
    if (state.status === 'ready' && state.modelId === id && state.kind === kind) await engine.unload()
    if (kind === 'webllm') await deleteModelAllInfoInCache(id, buildAppConfig(s.useMirror))
    else {
      const dtype = findOnnxModel(id, device)?.dtype ?? 'q4f16'
      await deleteOpfsWhere((key) => isOnnxWeightOf(key, id, dtype))
    }
    // 缓存删掉了，对应的「上次的模型」记录也一并清除（只清除正好是这个模型的记录）
    forgetLastModel(kind, id)
    refreshCache()
  }

  const select = (id: string) =>
    updateSettings(kind === 'webllm' ? { webllmModel: id } : kind === 'ort-webgpu' ? { ortModel: id } : { wasmModel: id })

  const selected = selectedModelFor(kind, s, hasF16)
  const isLoaded = state.status === 'ready' && state.modelId === selected && state.kind === kind
  const noGpu = caps ? !caps.webgpu : false

  return (
    <div>
      <Section title="推理方式">
        <Segmented<BackendPref>
          value={s.backend}
          onChange={(backend) => updateSettings({ backend })}
          options={[
            { value: 'auto', label: '自动' },
            { value: 'ort-webgpu', label: '显卡', disabled: noGpu },
            { value: 'webllm', label: '实验引擎', disabled: noGpu },
            { value: 'wasm', label: 'CPU' },
          ]}
        />
        <p className="mt-2 text-xs leading-5 text-zinc-500">
          {kind === 'webllm' && (
            <>
              当前：<b className="text-zinc-700 dark:text-zinc-300">实验引擎</b>，可选模型最多，在兼容的显卡上速度最快；部分显卡会算错、输出乱码，加载后会自动自检。
              {!hasF16 && ' 这块显卡不支持半精度计算，已自动换成兼容版本的模型。'}
            </>
          )}
          {kind === 'ort-webgpu' && (
            <>
              当前：<b className="text-zinc-700 dark:text-zinc-300">显卡</b>（默认），用显卡推理，兼容性最好。
              {s.backend === 'auto' && ' 「自动」模式在显卡可用时始终使用它。'}
            </>
          )}
          {kind === 'wasm' && (
            <>
              当前：<b className="text-zinc-700 dark:text-zinc-300">CPU</b>
              {caps?.wasmThreads ? '（多线程）' : '（单线程）'}，速度较慢，只适合小模型。
            </>
          )}
        </p>
        {webllmBroken && kind === 'webllm' && (
          <p className="mt-2 flex gap-1.5 rounded-lg border border-amber-200 bg-amber-50 p-2 text-xs leading-5 text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
            <CircleAlert size={14} className="mt-0.5 shrink-0" />
            实验引擎上次在这块显卡上自检未通过（输出乱码）。更新显卡驱动后可以再加载一次，重新自检。
          </p>
        )}
      </Section>

      <Section
        title="选择模型"
        extra={
          kind === 'webllm' && (
            <label className="flex items-center gap-1.5 text-xs text-zinc-500">
              <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
              显示全部
            </label>
          )
        }
      >
        {/* 实验引擎「显示全部」时有上百个模型，限制高度；其他引擎只有几个，展开下载地址时不用在小框里滚动 */}
        <div className={`flex flex-col gap-1.5 ${kind === 'webllm' ? 'max-h-[340px] overflow-y-auto pr-1' : ''}`}>
          {options.map((m) => {
            const rec = kind === 'webllm' ? findRecord(m.id) : undefined
            const active = selected === m.id
            const running = state.status === 'ready' && state.modelId === m.id && state.kind === kind
            const onnx = kind === 'webllm' ? undefined : findOnnxModel(m.id, device)
            const open = expanded === m.id && !!onnx
            return (
              <div
                key={m.id}
                role="button"
                tabIndex={0}
                onClick={() => select(m.id)}
                className={`group cursor-pointer rounded-lg border px-3 py-2 transition ${
                  active
                    ? 'border-indigo-400 bg-indigo-50/60 dark:border-indigo-600 dark:bg-indigo-950/30'
                    : 'border-zinc-200 hover:border-zinc-300 dark:border-zinc-800 dark:hover:border-zinc-700'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium">{shortName(m.id)}</span>
                  {running && (
                    <Badge tone="green">
                      <Zap size={10} />
                      运行中
                    </Badge>
                  )}
                  {cached[m.id] && !running && (
                    <Badge tone="indigo">
                      <HardDrive size={10} />
                      已缓存
                    </Badge>
                  )}
                  {hasFiles[m.id] && !cached[m.id] && !running && (
                    <Badge tone="amber">
                      <HardDrive size={10} />
                      {kind === 'webllm' ? '部分下载' : '未完成或来自另一下载源'}
                    </Badge>
                  )}
                  {(cached[m.id] || hasFiles[m.id]) && (
                    <button
                      title={busy ? '生成中，结束后才能删除' : '删除缓存'}
                      disabled={busy}
                      onClick={(e) => {
                        e.stopPropagation()
                        removeCache(m.id)
                      }}
                      className="ml-auto hidden text-zinc-400 hover:text-red-500 disabled:cursor-not-allowed disabled:opacity-40 group-hover:block"
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
                <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-zinc-500">
                  {rec?.vram_required_MB && <span>显存 ≈ {(rec.vram_required_MB / 1024).toFixed(1)} GB</span>}
                  {m.size && <span>{m.size}</span>}
                  {m.note && <span>{m.note}</span>}
                  {onnx && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation()
                        setExpanded(open ? null : m.id)
                      }}
                      className="ml-auto flex items-center gap-0.5 text-zinc-400 hover:text-indigo-600"
                    >
                      <Download size={11} />
                      下载地址 / 导入
                      <ChevronDown size={11} className={`transition ${open ? 'rotate-180' : ''}`} />
                    </button>
                  )}
                </div>
                {open && onnx && (
                  <ModelDownload
                    model={onnx}
                    host={hfHost(s.useMirror)}
                    cachedFiles={opfsFiles}
                    disabled={loading ? '模型加载中，加载结束后才能导入' : ''}
                    onImported={refreshCache}
                  />
                )}
              </div>
            )
          })}
        </div>

        <div className="mt-3 flex gap-2">
          <button onClick={onLoad} disabled={loading || isLoaded || busy} className={`${btnPrimary} flex-1`}>
            {loading ? <LoaderCircle size={14} className="animate-spin" /> : isLoaded ? <CircleCheck size={14} /> : null}
            {loading ? '加载中…' : isLoaded ? '已加载' : cached[selected] ? '加载（来自缓存）' : '下载并加载'}
          </button>
          {state.status === 'ready' && (
            <button onClick={engine.unload} disabled={busy} className={btnGhost}>
              卸载
            </button>
          )}
        </div>
        {busy && <p className="mt-2 text-[11px] text-amber-600 dark:text-amber-400">正在生成回答，结束后才能切换、卸载或删除模型缓存</p>}
        {loading && (
          <div className="mt-3">
            <ProgressBar value={state.progress.progress} />
            <p className="mt-1.5 line-clamp-3 break-all text-[11px] leading-4 text-zinc-500">{state.progress.text}</p>
          </div>
        )}
        {state.status === 'ready' && state.loadSeconds !== undefined && (
          <p className="mt-2 text-[11px] text-zinc-500">
            {shortName(state.modelId)}（{state.kind && BACKEND_LABEL[state.kind]}）已就绪，用时 {state.loadSeconds.toFixed(1)}s
            {state.selfTest && (state.selfTest.ok ? ' · 自检通过' : '')}
          </p>
        )}
        {state.status === 'ready' && state.selfTest && !state.selfTest.ok && (
          <p className="mt-2 break-all text-xs text-red-500">
            自检未通过：测试问题“法国首都是哪里”的回答是「{state.selfTest.sample || '（空）'}」
          </p>
        )}
        {state.status === 'error' && <p className="mt-2 whitespace-pre-wrap break-all text-xs text-red-500">{state.error}</p>}
        <label className="mt-3 flex items-start gap-2 text-xs leading-5 text-zinc-600 dark:text-zinc-400">
          <input
            type="checkbox"
            className="mt-1"
            checked={s.autoLoad}
            onChange={(e) => updateSettings({ autoLoad: e.target.checked })}
          />
          <span>
            刷新页面后自动加载上次的模型
            <span className="block text-[11px] text-zinc-400">
              {!last
                ? '还没有记录：先手动加载一次模型，加载成功并通过自检后就会记住，之后刷新会自动加载。点「卸载」或删除该模型的缓存会清除记录'
                : `上次：${shortName(last.id)}（${BACKEND_LABEL[last.kind]}）· ${
                    last.kind !== kind
                      ? '当前选择的是其他后端，刷新后不会自动加载'
                      : lastCached === false
                        ? '本地缓存不完整，刷新后不会自动加载'
                        : '本地缓存完整时，刷新后自动加载'
                  }`}
            </span>
          </span>
        </label>
      </Section>

      <Section title="生成参数">
        <Field label="温度 temperature" hint={s.temperature.toFixed(2)}>
          <input
            type="range"
            min={0}
            max={1.5}
            step={0.05}
            value={s.temperature}
            onChange={(e) => updateSettings({ temperature: +e.target.value })}
            className="w-full accent-indigo-600"
          />
        </Field>
        <Field label="最大生成长度" hint={`${s.maxTokens} tokens`}>
          <input
            type="range"
            min={128}
            max={4096}
            step={128}
            value={s.maxTokens}
            onChange={(e) => updateSettings({ maxTokens: +e.target.value })}
            className="w-full accent-indigo-600"
          />
        </Field>
        <Field label={kind === 'webllm' ? '上下文窗口（重新加载模型后生效）' : '上下文窗口（历史消息截断预算）'}>
          <select value={s.contextWindow} onChange={(e) => updateSettings({ contextWindow: +e.target.value })} className={inputCls}>
            {[2048, 4096, 8192, 16384].map((n) => (
              <option key={n} value={n}>
                {n} tokens{n >= 8192 ? '（占用更多显存）' : ''}
              </option>
            ))}
          </select>
        </Field>
        {supportsThinkingToggle(selected) && (
          <label className="mb-3 flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400">
            <input type="checkbox" checked={s.enableThinking} onChange={(e) => updateSettings({ enableThinking: e.target.checked })} />
            开启深度思考（Qwen3 的 &lt;think&gt; 推理模式，更慢但更准）
          </label>
        )}
        <Field label="系统提示词">
          <textarea
            value={s.systemPrompt}
            onChange={(e) => updateSettings({ systemPrompt: e.target.value })}
            rows={4}
            className={`${inputCls} resize-y text-xs leading-5`}
          />
        </Field>
      </Section>

      <Section title="语音输入">
        <Field label="识别模型（首次使用时下载）">
          <select value={s.asrModel} onChange={(e) => updateSettings({ asrModel: e.target.value })} className={inputCls}>
            {ASR_MODELS.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}（显卡 {formatSize(m.gpuMB)} / CPU {formatSize(m.cpuMB)}）
              </option>
            ))}
          </select>
        </Field>
        <Field label="识别语言">
          <Segmented<AsrLanguage>
            value={s.asrLanguage}
            onChange={(asrLanguage) => updateSettings({ asrLanguage })}
            options={[
              { value: 'zh', label: '中文（简体，带标点）' },
              { value: 'en', label: 'English' },
            ]}
          />
        </Field>
        <p className="text-xs leading-5 text-zinc-500">
          点输入框右侧的麦克风开始说话，再点一次结束。录音只在本机识别，结果填进输入框，确认后再发送。
        </p>
      </Section>

      <Section title="下载源">
        <Segmented<'hf' | 'mirror'>
          value={s.useMirror ? 'mirror' : 'hf'}
          onChange={(v) => updateSettings({ useMirror: v === 'mirror' })}
          options={[
            { value: 'hf', label: '官方源' },
            { value: 'mirror', label: '国内镜像' },
          ]}
        />
        <p className="mt-2 text-xs leading-5 text-zinc-500">
          国内网络访问官方源较慢时可以切换到镜像。缓存按下载地址区分，切换后已缓存的模型需要重新下载。
        </p>
        {state.status === 'ready' && state.kind === kind && (
          <button onClick={() => removeCache(state.modelId)} disabled={busy} className={`${btnDanger} mt-3 w-full`}>
            <Trash2 size={14} /> 删除当前模型缓存
          </button>
        )}
      </Section>
    </div>
  )
}
