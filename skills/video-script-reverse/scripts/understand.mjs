/**
 * understand.mjs —— 无对白视频的「剧情归纳层」
 *
 * extract.mjs 只给骨架（镜头边界 + 台词）。本脚本把骨架 + 一张 contact sheet
 * 一起交给视觉模型，让它产出结构化剧本：每个镜头的景别/内容/叙事功能 + 整体大纲。
 *
 * 成本：每次 1 张图 + 1 次文本请求。不做逐帧，符合「不密集抽帧」的红线。
 *
 * 用法：
 *   node understand.mjs <extract.json 所在目录> [--frames-note "说明"]
 */

import { readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { basename } from 'node:path'

const DEFAULTS = {
  url: 'https://api.camel-hub.cn/v1/chat/completions',
  model: 'deepseek-v4.1-flash',
  maxTokens: 8000,
  timeoutMs: 180_000,
}

async function resolveKey() {
  if (process.env.VIDEO_VLM_KEY) return process.env.VIDEO_VLM_KEY
  const cred = join(homedir(), '.dsh', '.credentials.yaml')
  if (!existsSync(cred)) return ''
  const text = await readFile(cred, 'utf8')
  for (const n of ['CAMEL_DEFAULT_KEY', 'VIDEO_API_KEY', 'TEN_ROUTER_KEY']) {
    const m = text.match(new RegExp(`${n}\\s*:\\s*(sk-\\S+)`))
    if (m) return m[1]
  }
  return ''
}

function buildPrompt(skeleton, hasDialogue, note) {
  const { video, scenes, transcript } = skeleton
  const sceneLines = scenes
    .map((s) => {
      const t = `${s.startSec.toFixed(1)}-${s.endSec.toFixed(1)}s`
      const d = s.dialogue ? ` 台词:"${s.dialogue}"` : ''
      return `  镜头${s.index} ${t}${d}`
    })
    .join('\n')

  const lines = [
    '你是资深短视频编导，任务是把一段视频还原成可复用的剧本。',
    '',
    `视频信息：时长 ${video.durationSec?.toFixed?.(1) ?? '?'} 秒，`,
    `分辨率 ${video.width ?? '?'}x${video.height ?? '?'}，音轨：${video.hasAudio ? '有' : '无'}。`,
    '',
    'ffmpeg scdet 检测到的镜头边界（这是真实切点，请以它为准）：',
    sceneLines,
    '',
  ]

  if (hasDialogue) {
    lines.push('ASR 转写的台词（可能有同音错字，专有名词标 [?]）：')
    for (const s of transcript.segments) {
      lines.push(`  [${s.start.toFixed(1)}s] ${s.text}`)
    }
    lines.push('')
  } else {
    lines.push('注意：这个视频没有对白。必须完全依靠画面推断内容与叙事结构。', '')
  }

  lines.push(
    '下面给你一张按时间顺序排列的帧拼图（各帧左上角有时间戳），请结合它补全画面信息。',
    '',
    '请只输出 JSON（不要 markdown 代码块），结构如下：',
    '{',
    '  "outline": "整体大纲：这段视频讲了什么，2-4 句",',
    '  "structure": "叙事结构判断，如：悬念开场-冲突升级-反转-落点",',
    '  "scenes": [',
    '    {',
    '      "index": 1,',
    '      "startSec": 0,',
    '      "endSec": 1.3,',
    '      "shotSize": "景别，如 特写/近景/中景/全景",',
    '      "camera": "机位或运动，如 固定/推/摇/手持",',
    '      "content": "画面里发生了什么，具体到人和物",',
    '      "function": "这个镜头在叙事上起什么作用",',
    '      "dialogue": "该镜头台词，无则空字符串"',
    '    }',
    '  ],',
    '  "unknowns": ["无法从图中确认的信息，如实列出"]',
    '}',
    '',
    '要求：',
    '1. scenes 的数量与顺序必须和上面 scdet 的镜头一一对应，不要自行增删。',
    '2. 看不清的内容写进 unknowns，绝不编造。',
    '3. 若某镜头判断不了景别/机位，填 "未确定"。',
  )
  if (note) lines.push(`4. 额外关注：${note}`)
  return lines.join('\n')
}

/**
 * 容错解析：模型长输出常被 max_tokens 截断，JSON.parse 会整条失败。
 * 先试完整解析；失败则补齐未闭合的括号再试；再失败就用正则抓顶层字段。
 */
function parseLoose(text) {
  try {
    return JSON.parse(text)
  } catch {
    // 尝试补齐截断的 JSON：去掉末尾不完整的字段，闭合括号
    const repaired = repairTruncatedJson(text)
    if (repaired) {
      try {
        return JSON.parse(repaired)
      } catch {
        /* 继续降级 */
      }
    }
    // 最后手段：用正则抓 outline / structure 与尽可能多的完整 scene 对象
    const grab = (k) => {
      const m = text.match(new RegExp(`"${k}"\\s*:\\s*"([\\s\\S]*?)"\\s*[,}]`))
      return m ? m[1] : ''
    }
    const scenes = []
    const re = /\{[^{}]*"index"\s*:\s*\d+[^{}]*\}/g
    for (const m of text.matchAll(re)) {
      try {
        scenes.push(JSON.parse(m[0]))
      } catch {
        /* 跳过坏对象 */
      }
    }
    const outline = grab('outline')
    if (!outline && scenes.length === 0) return null
    return { outline, structure: grab('structure'), scenes, unknowns: ['模型输出被截断，已抢救部分内容'] }
  }
}

/** 从后往前丢弃不完整的尾部字段，直到括号能配平。 */
function repairTruncatedJson(text) {
  const open = []
  let inStr = false
  let esc = false
  let lastComplete = -1
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{' || ch === '[') open.push(ch === '{' ? '}' : ']')
    else if (ch === '}' || ch === ']') {
      open.pop()
      if (open.length === 1) lastComplete = i
    }
  }
  if (inStr) return null
  // 砍到最后一个“对象闭合且在数组内”的位置，再补括号
  if (lastComplete < 0) return null
  let head = text.slice(0, lastComplete + 1)
  const tail = []
  // 重新计算 head 的未闭合栈
  const stack = []
  let s2 = false
  let e2 = false
  for (const ch of head) {
    if (s2) {
      if (e2) e2 = false
      else if (ch === '\\') e2 = true
      else if (ch === '"') s2 = false
      continue
    }
    if (ch === '"') s2 = true
    else if (ch === '{') stack.push('}')
    else if (ch === '[') stack.push(']')
    else if (ch === '}' || ch === ']') stack.pop()
  }
  while (stack.length) tail.push(stack.pop())
  return head + tail.join('')
}
function stripFences(t) {
  const s = String(t).trim()
  const m = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/)
  return m ? m[1] : s
}

async function main() {
  const argv = process.argv.slice(2)
  const dir = resolve(argv.find((a) => !a.startsWith('-')) || '.')
  const noteIdx = argv.indexOf('--frames-note')
  const note = noteIdx >= 0 ? argv[noteIdx + 1] : ''

  const jsonPath = join(dir, 'extract.json')
  if (!existsSync(jsonPath)) {
    console.error(`找不到 ${jsonPath}，请先运行 extract.mjs`)
    process.exit(2)
  }
  const skeleton = JSON.parse(await readFile(jsonPath, 'utf8'))
  const hasDialogue = (skeleton.transcript?.segments?.length ?? 0) > 0

  if (!skeleton.contactSheet || !existsSync(skeleton.contactSheet)) {
    console.error('缺少 contact sheet，请用 extract.mjs --sheet 重新生成')
    process.exit(2)
  }

  const apiKey = await resolveKey()
  if (!apiKey) {
    console.error('未找到视觉模型 key（VIDEO_VLM_KEY 或 ~/.dsh/.credentials.yaml）')
    process.exit(2)
  }

  const b64 = (await readFile(skeleton.contactSheet)).toString('base64')
  const prompt = buildPrompt(skeleton, hasDialogue, note)

  console.error('[understand] 调用视觉模型（1 张拼图 + 1 次文本）…')
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), DEFAULTS.timeoutMs)
  let res
  try {
    res = await fetch(process.env.VIDEO_VLM_URL || DEFAULTS.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: process.env.VIDEO_VLM_MODEL || DEFAULTS.model,
        max_tokens: DEFAULTS.maxTokens,
        temperature: 0,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } },
            ],
          },
        ],
      }),
      signal: ac.signal,
    })
  } finally {
    clearTimeout(timer)
  }

  if (!res.ok) {
    console.error(`视觉模型 HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`)
    process.exit(1)
  }
  const body = await res.json()
  const raw = body?.choices?.[0]?.message?.content
  const text = Array.isArray(raw)
    ? raw.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('')
    : raw
  if (!text) {
    console.error(`视觉模型无输出: ${JSON.stringify(body).slice(0, 300)}`)
    process.exit(1)
  }

  let parsed = parseLoose(stripFences(text))
  if (!parsed) {
    parsed = { outline: '', structure: '', scenes: [], unknowns: ['模型未返回合法 JSON'], raw: text }
  }

  const result = {
    video: basename(skeleton.video.path),
    hasDialogue,
    model: process.env.VIDEO_VLM_MODEL || DEFAULTS.model,
    ...parsed,
  }

  const outPath = join(dir, 'script.json')
  await writeFile(outPath, JSON.stringify(result, null, 2), 'utf8')
  console.log(JSON.stringify({ ok: true, output: outPath, outline: result.outline }, null, 2))
}

main().catch((e) => {
  console.error(`[understand] 失败: ${e?.message ?? e}`)
  process.exit(1)
})
