#!/usr/bin/env node
/**
 * extract.mjs —— 视频内容反推的「廉价采集层」
 *
 * 思路：不做密集抽帧。只用两条廉价信号重建剧本骨架：
 *   1) ffmpeg scdet  → 镜头边界（秒级，纯滤镜，不耗 AI）
 *   2) whisper ASR   → 带时间戳的台词（一次 HTTP 调用）
 * 再可选地把 N 帧拼成「一张」contact sheet（只值 1 次视觉调用）。
 *
 * 用法：
 *   node extract.mjs <video> [--out <dir>] [--sheet] [--sheet-frames 16]
 *                             [--max-shot 60] [--chunk-sec 600]
 *
 * 输出：<out>/extract.json（结构化）+ <out>/剧本骨架.md（人读）+ 可选 sheet.jpg
 *
 * 环境变量：
 *   VIDEO_ASR_URL    默认 https://api.camel-hub.cn/v1/audio/transcriptions
 *   VIDEO_ASR_MODEL  默认 whisper-1
 *   VIDEO_ASR_KEY    默认从 ~/.dsh/.credentials.yaml 的 CAMEL_DEFAULT_KEY 读取
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve, basename, dirname } from 'node:path'
import { homedir, tmpdir } from 'node:os'

const execFileAsync = promisify(execFile)

const DEFAULTS = {
  asrUrl: 'https://api.camel-hub.cn/v1/audio/transcriptions',
  asrModel: 'whisper-1',
  sceneThreshold: 10,
  chunkSec: 900,
  sheetFrames: 16,
}

// ---------------------------------------------------------------- 参数

function parseArgs(argv) {
  const opts = { out: '', sheet: false, sheetFrames: 0, chunkSec: 0 }
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out') opts.out = argv[++i]
    else if (a === '--sheet') opts.sheet = true
    else if (a === '--sheet-frames') opts.sheetFrames = Number(argv[++i])
    else if (a === '--chunk-sec') opts.chunkSec = Number(argv[++i])
    else if (a === '--help' || a === '-h') opts.help = true
    else if (!a.startsWith('-')) positional.push(a)
  }
  opts.video = positional[0]
  return opts
}

// ---------------------------------------------------------------- 工具

async function which(cmd) {
  try {
    await execFileAsync(cmd, ['-version'], { timeout: 20_000 })
    return true
  } catch {
    return false
  }
}

/** 读取 ASR key：env 优先，其次 DSH 凭据文件。 */
async function resolveApiKey() {
  if (process.env.VIDEO_ASR_KEY) return process.env.VIDEO_ASR_KEY
  const cred = join(homedir(), '.dsh', '.credentials.yaml')
  if (!existsSync(cred)) return ''
  const text = await readFile(cred, 'utf8')
  for (const name of ['CAMEL_DEFAULT_KEY', 'VIDEO_API_KEY', 'TEN_ROUTER_KEY']) {
    const m = text.match(new RegExp(`${name}\\s*:\\s*(sk-\\S+)`))
    if (m) return m[1]
  }
  return ''
}

/** ffprobe → 时长/是否含音轨/分辨率/fps。 */
async function probe(video) {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', video],
    { maxBuffer: 16 * 1024 * 1024 },
  )
  const j = JSON.parse(stdout)
  const streams = j.streams ?? []
  const v = streams.find((s) => s.codec_type === 'video')
  const a = streams.find((s) => s.codec_type === 'audio')
  const ratio = (r) => {
    if (!r || typeof r !== 'string') return undefined
    const [n, d] = r.split('/').map(Number)
    if (!d) return undefined
    return Math.round((n / d) * 100) / 100
  }
  return {
    durationSec: j.format?.duration ? Number(j.format.duration) : undefined,
    sizeBytes: j.format?.size ? Number(j.format.size) : undefined,
    container: j.format?.format_name,
    hasAudio: !!a,
    hasVideo: !!v,
    width: v?.width,
    height: v?.height,
    fps: ratio(v?.avg_frame_rate),
    videoCodec: v?.codec_name,
    audioCodec: a?.codec_name,
  }
}

/** ffmpeg scdet → 镜头边界 [{ timeSec, score }]。失败时返回 []，由调用方降级。 */
async function detectShots(video, threshold) {
  try {
    const { stderr } = await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner', '-v', 'info',
        '-i', video,
        '-vf', `scdet=threshold=${threshold},metadata=print`,
        '-an', '-f', 'null', '-',
      ],
      { maxBuffer: 64 * 1024 * 1024, timeout: 900_000 },
    )
    const shots = []
    let lastScore
    for (const line of stderr.split('\n')) {
      const s = line.match(/lavfi\.scd\.score=([0-9.]+)/)
      if (s) lastScore = Number(s[1])
      const t = line.match(/lavfi\.scd\.time=([0-9.]+)/)
      if (t) shots.push({ timeSec: Number(t[1]), score: lastScore ?? null })
    }
    return shots.sort((x, y) => x.timeSec - y.timeSec)
  } catch {
    return []
  }
}

/** 镜头边界 → 段落 [{ index, startSec, endSec }]。无边界时整片一段。 */
function buildScenes(shots, durationSec) {
  const dur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0
  const bounds = shots
    .map((s) => s.timeSec)
    .filter((t) => Number.isFinite(t) && t > 0.05 && (!dur || t < dur - 0.05))
  const scenes = []
  let prev = 0
  for (const b of bounds) {
    if (b > prev) scenes.push({ startSec: prev, endSec: b })
    prev = b
  }
  if (!dur || prev < dur) scenes.push({ startSec: prev, endSec: dur || prev })
  return scenes.map((s, i) => ({
    index: i + 1,
    startSec: Math.round(s.startSec * 100) / 100,
    endSec: Math.round(s.endSec * 100) / 100,
  }))
}

/** 抽取一段音频为 mp3（16k 单声道），控制上传体积。 */
async function extractAudioChunk(video, startSec, durSec, outFile) {
  const args = ['-y', '-v', 'error']
  if (startSec > 0) args.push('-ss', String(startSec))
  args.push('-i', video, '-t', String(durSec), '-vn', '-ac', '1', '-ar', '16000', '-b:a', '64k', outFile)
  await execFileAsync('ffmpeg', args, { maxBuffer: 32 * 1024 * 1024, timeout: 900_000 })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 429/5xx 属于可重试；重试 3 次，指数退避。 */
async function fetchWithRetry(url, init, { retries = 3, label = 'ASR' } = {}) {
  let lastErr
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, init)
      if (res.ok) return res
      const body = await res.text().catch(() => '')
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const wait = 1500 * Math.pow(2, attempt)
        console.error(`[extract]     ${label} ${res.status}，${wait}ms 后重试（${attempt + 1}/${retries}）`)
        await sleep(wait)
        continue
      }
      throw new Error(`${label} HTTP ${res.status}: ${body.slice(0, 300)}`)
    } catch (err) {
      lastErr = err
      const retriable = /HTTP (429|5\d\d)/.test(String(err?.message)) || /fetch failed|ECONNRESET|ETIMEDOUT|network/i.test(String(err?.message))
      if (retriable && attempt < retries) {
        const wait = 1500 * Math.pow(2, attempt)
        console.error(`[extract]     ${label} 网络错误，${wait}ms 后重试（${attempt + 1}/${retries}）`)
        await sleep(wait)
        continue
      }
      throw err
    }
  }
  throw lastErr
}

/** 调 OpenAI 兼容 /audio/transcriptions，返回 { text, language, segments }。 */
async function transcribeChunk(file, { asrUrl, asrModel, apiKey }) {
  const buf = await readFile(file)
  const form = new FormData()
  form.append('file', new Blob([buf], { type: 'audio/mpeg' }), basename(file))
  form.append('model', asrModel)
  form.append('response_format', 'verbose_json')

  const res = await fetchWithRetry(asrUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  })
  const j = await res.json()
  const segments = Array.isArray(j.segments)
    ? j.segments
        .map((s) => ({
          start: Number(s.start) || 0,
          end: Number(s.end) || 0,
          text: String(s.text ?? '').trim(),
        }))
        .filter((s) => s.text)
    : []
  const text = typeof j.text === 'string' && j.text ? j.text : segments.map((s) => s.text).join(' ')
  if (!segments.length && text) segments.push({ start: 0, end: 0, text })
  return { text, language: j.language ?? null, segments }
}

/** 长音频按时长切片转写，拼回全局时间轴并去重。 */
async function transcribeVideo(video, durationSec, cfg, tmpDir) {
  const chunk = cfg.chunkSec > 0 ? cfg.chunkSec : DEFAULTS.chunkSec
  const total = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0
  const pieces = total > chunk ? Math.ceil(total / chunk) : 1

  const all = []
  let language = null
  for (let i = 0; i < pieces; i++) {
    const start = i * chunk
    // 最后一片可能极短，短于 1.5s 直接跳过（ASR 对极短音频会 503）
    const remaining = total - start
    // 不再加 2 秒重叠：重叠会让 ASR 把同一句转写两遍，去重靠文本匹配并不可靠
    const dur = total > chunk ? Math.min(chunk, remaining) : (total || chunk)
    if (remaining < 1.5) break
    const file = join(tmpDir, `audio-${String(i).padStart(3, '0')}.mp3`)
    await extractAudioChunk(video, start, dur, file)
    const st = await stat(file).catch(() => null)
    if (!st || st.size < 8 * 1024) {
      // 太小说明这一片没内容，跳过而不是送给 ASR 换 503
      await rm(file, { force: true })
      continue
    }
    const r = await transcribeChunk(file, cfg)
    if (!language && r.language) language = r.language
    for (const s of r.segments) {
      const abs = { start: s.start + start, end: s.end + start, text: s.text }
      // 跨片重叠区去重
      const dup = all.some((p) => Math.abs(p.start - abs.start) < 1.0 && p.text === abs.text)
      if (!dup) all.push(abs)
    }
    await rm(file, { force: true })
  }
  all.sort((a, b) => a.start - b.start)
  return {
    language,
    segments: all,
    text: all.map((s) => s.text).join(' '),
    chunked: pieces > 1,
    chunkCount: pieces,
  }
}

/** 生成一张 contact sheet（N 帧拼图），只值一次视觉调用。 */
async function makeContactSheet(video, durationSec, frames, outFile) {
  const dur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0
  if (!dur) throw new Error('无法确定时长，跳过 contact sheet')
  const n = Math.max(4, Math.min(64, frames))
  const cols = n <= 9 ? 3 : n <= 16 ? 4 : n <= 25 ? 5 : 6
  const rows = Math.ceil(n / cols)
  const step = dur / n
  // fps 取 1/step 均匀采样，tile 拼图
  const filter =
    `fps=1/${step.toFixed(4)},scale=320:-2,` +
    `drawtext=text='%{pts\\:hms}':x=8:y=8:fontsize=18:fontcolor=white:box=1:boxcolor=black@0.6,tile=${cols}x${rows}:padding=4:color=black`
  try {
    await execFileAsync(
      'ffmpeg',
      ['-y', '-v', 'error', '-i', video, '-vf', filter, '-frames:v', '1', '-q:v', '3', outFile],
      { maxBuffer: 32 * 1024 * 1024, timeout: 900_000 },
    )
    return outFile
  } catch {
    // drawtext 缺字体时降级为纯拼图
    const fallback = `fps=1/${step.toFixed(4)},scale=320:-2,tile=${cols}x${rows}:padding=4:color=black`
    await execFileAsync(
      'ffmpeg',
      ['-y', '-v', 'error', '-i', video, '-vf', fallback, '-frames:v', '1', '-q:v', '3', outFile],
      { maxBuffer: 32 * 1024 * 1024, timeout: 900_000 },
    )
    return outFile
  }
}

/**
 * 把台词按时间落入镜头段落，形成剧本骨架。
 * 一句台词只归属它起点所在的那个镜头，避免跨镜重复。
 */
function mergeScenesWithDialogue(scenes, segments) {
  const assigned = new Set()
  return scenes.map((sc) => {
    const lines = segments.filter((s, i) => {
      if (assigned.has(i)) return false
      const inScene = s.start >= sc.startSec && s.start < sc.endSec
      if (!inScene) return false
      assigned.add(i)
      return true
    })
    return {
      ...sc,
      lines,
      dialogue: lines.map((l) => l.text).join(' '),
    }
  })
}

function renderMarkdown(result) {
  const { video, scenes, transcript } = result
  const L = []
  L.push(`# 剧本骨架：${basename(video.path)}`)
  L.push('')
  L.push(`- 时长：${video.durationSec?.toFixed?.(1) ?? '?'} 秒`)
  L.push(`- 画面：${video.width ?? '?'}×${video.height ?? '?'} @ ${video.fps ?? '?'}fps`)
  L.push(`- 音轨：${video.hasAudio ? '有' : '无'}`)
  L.push(`- 镜头数：${scenes.length}`)
  L.push(`- 台词段数：${transcript.segments.length}（语言 ${transcript.language ?? '未知'}）`)
  if (transcript.chunked) {
    L.push(`- ⚠ 音频按 ${transcript.chunkCount} 片转写，切片边界可能丢字，重要台词建议核对原片`)
  }
  L.push('')
  L.push('## 分段（镜头 + 台词）')
  L.push('')
  for (const sc of scenes) {
    const t = `${fmt(sc.startSec)}–${fmt(sc.endSec)}`
    L.push(`### ${t}  镜头 ${sc.index}（${(sc.endSec - sc.startSec).toFixed(1)}s）`)
    if (sc.lines.length) {
      for (const l of sc.lines) L.push(`- [${fmt(l.start)}] ${l.text}`)
    } else {
      L.push('- （无台词）')
    }
    L.push('')
  }
  if (transcript.segments.length) {
    L.push('## 完整台词')
    L.push('')
    for (const s of transcript.segments) L.push(`[${fmt(s.start)}→${fmt(s.end)}] ${s.text}`)
    L.push('')
  }
  return L.join('\n')
}

function fmt(sec) {
  const s = Math.max(0, Number(sec) || 0)
  const m = Math.floor(s / 60)
  const r = (s % 60).toFixed(1).padStart(4, '0')
  return `${m}:${r}`
}

// ---------------------------------------------------------------- 主流程

async function main() {
  const opts = parseArgs(process.argv.slice(2))

  if (opts.help || !opts.video) {
    console.log(`用法: node extract.mjs <video> [--out dir] [--sheet] [--sheet-frames N] [--chunk-sec N]

  --out <dir>        输出目录（默认 ./extract-out）
  --sheet            额外生成一张 contact sheet 拼图（N 帧合成 1 图，只值 1 次视觉调用）
  --sheet-frames N   拼图帧数（默认 16，范围 4-64）
  --chunk-sec N      ASR 切片长度（默认 600 秒）

环境变量：
  VIDEO_ASR_URL / VIDEO_ASR_MODEL / VIDEO_ASR_KEY`)
    process.exit(opts.video ? 0 : 2)
  }

  const video = resolve(opts.video)
  if (!existsSync(video)) {
    console.error(`找不到文件: ${video}`)
    process.exit(2)
  }

  if (!(await which('ffmpeg'))) {
    console.error('缺少 ffmpeg，请先安装（winget install Gyan.FFmpeg）')
    process.exit(2)
  }
  if (!(await which('ffprobe'))) {
    console.error('缺少 ffprobe（通常随 ffmpeg 一同安装）')
    process.exit(2)
  }

  const outDir = resolve(opts.out || 'extract-out')
  await mkdir(outDir, { recursive: true })
  const tmpDir = join(tmpdir(), `dsh-vid-${Date.now()}`)
  await mkdir(tmpDir, { recursive: true })

  const log = (m) => console.error(`[extract] ${m}`)

  try {
    log('1/5 ffprobe 读取元数据…')
    const meta = await probe(video)
    log(`     时长 ${meta.durationSec?.toFixed(1)}s，音轨 ${meta.hasAudio ? '有' : '无'}`)

    log('2/5 scdet 检测镜头边界…')
    const shots = await detectShots(video, DEFAULTS.sceneThreshold)
    const scenes0 = buildScenes(shots, meta.durationSec)
    log(`     镜头 ${scenes0.length} 个（切点 ${shots.length} 处）`)

    let transcript = { language: null, segments: [], text: '' }
    let asrError = null
    if (meta.hasAudio) {
      log('3/5 ASR 转写…')
      const apiKey = await resolveApiKey()
      if (!apiKey) {
        asrError = '未找到 ASR key（VIDEO_ASR_KEY 或 ~/.dsh/.credentials.yaml 的 CAMEL_DEFAULT_KEY）'
        log(`     跳过：${asrError}`)
      } else {
        try {
          transcript = await transcribeVideo(
            video,
            meta.durationSec,
            {
              asrUrl: process.env.VIDEO_ASR_URL || DEFAULTS.asrUrl,
              asrModel: process.env.VIDEO_ASR_MODEL || DEFAULTS.asrModel,
              apiKey,
              chunkSec: opts.chunkSec || DEFAULTS.chunkSec,
            },
            tmpDir,
          )
          log(`     ${transcript.segments.length} 段台词，语言 ${transcript.language ?? '?'}`)
        } catch (err) {
          asrError = String(err?.message ?? err)
          log(`     失败：${asrError}`)
        }
      }
    } else {
      log('3/5 无音轨，跳过 ASR')
    }

    log('4/5 合并镜头与台词…')
    const scenes = mergeScenesWithDialogue(scenes0, transcript.segments)

    let sheetPath = null
    if (opts.sheet) {
      log('5/5 生成 contact sheet…')
      try {
        sheetPath = join(outDir, 'sheet.jpg')
        await makeContactSheet(
          video,
          meta.durationSec,
          opts.sheetFrames || DEFAULTS.sheetFrames,
          sheetPath,
        )
        log(`     ${sheetPath}`)
      } catch (err) {
        log(`     失败：${String(err?.message ?? err).slice(0, 200)}`)
        sheetPath = null
      }
    } else {
      log('5/5 跳过 contact sheet（加 --sheet 可生成）')
    }

    const result = {
      video: { path: video, ...meta },
      shots,
      scenes,
      transcript,
      asrError,
      contactSheet: sheetPath,
    }

    const jsonPath = join(outDir, 'extract.json')
    await writeFile(jsonPath, JSON.stringify(result, null, 2), 'utf8')
    const mdPath = join(outDir, '剧本骨架.md')
    await writeFile(mdPath, renderMarkdown(result), 'utf8')

    // 给调用方（agent）在 stdout 上返回一个紧凑摘要
    console.log(
      JSON.stringify(
        {
          ok: true,
          video: basename(video),
          durationSec: meta.durationSec,
          hasAudio: meta.hasAudio,
          sceneCount: scenes.length,
          dialogueSegments: transcript.segments.length,
          language: transcript.language,
          asrError,
          contactSheet: sheetPath,
          outputs: { json: jsonPath, markdown: mdPath },
        },
        null,
        2,
      ),
    )
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

main().catch((err) => {
  console.error(`[extract] 失败: ${err?.message ?? err}`)
  process.exit(1)
})
