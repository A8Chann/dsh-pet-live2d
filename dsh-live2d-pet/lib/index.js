/**
 * dsh-live2d-pet — host half.
 *
 * A self-contained Live2D desk-pet plugin for the DSH Web GUI. It is
 * deliberately independent of any other pet plugin: it discovers Live2D pet
 * directories itself, serves their model reference closure, serves the Live2D
 * runtime files, and answers one catalog endpoint the browser half renders.
 *
 * Discovery follows the DSH pet convention: every directory under
 * '$DSH_HOME/pets/<id>/' holding a pet.json whose 'renderer' is 'live2d'.
 * The model's declared reference closure (moc3, textures, motions, physics,
 * expressions) is the allow-list the asset route serves — a crafted '..'
 * segment can never match, and realpath containment is the second layer.
 *
 * The proprietary Cubism Core runtime is NEVER bundled or downloaded by this
 * plugin: it is read from the user-supplied
 * '$DSH_HOME/pets/.runtime/live2dcubismcore.min.js'.
 *
 * buildRoutes() is exported so the same route table can be mounted by the
 * DSH web server (apply) and by tests.
 */

import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createDisplayLayer } from './display.js'
import { desktopHint, desktopSupported, resolveDesktopBinary } from './desktop.js'
import { readSettings, writeSettings } from './settings.js'
import {
  SOUND_PHASES, MAX_SOUND_BODY, decodeSound, readSound, resetSound, writeSound,
  addLibrarySound, deleteLibrarySound, listLibrarySounds, readLibrarySound, renameLibrarySound, replaceLibrarySound,
} from './sound-files.js'

export const name = 'live2d-pet'

export const inject = ['webServer']

/** Browser-facing API base. */
export const API = '/api/live2d-pet'

/** Size ceilings per served file class, in bytes. */
const CAP_JSON = 64 * 1024
const CAP_IMAGE = 24 * 1024 * 1024
const CAP_MODEL = 48 * 1024 * 1024
const CAP_RUNTIME = 24 * 1024 * 1024
// 语音文件：一条台词一般几十 KB，留足余量。
const CAP_AUDIO = 2 * 1024 * 1024

const MIME = {
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.json': 'application/json; charset=utf-8',
  '.moc3': 'application/octet-stream',
  '.js': 'application/javascript; charset=utf-8',
  // 语音：必须显式给 audio/*，否则 `<audio>` 拿到 application/octet-stream ——
  // Chromium 靠嗅探还能播，WebKit 会直接拒绝。
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
}

/** $DSH_HOME (defaults to ~/.dsh). */
export function dshHome() {
  const raw = process.env.DSH_HOME
  return raw !== undefined && raw.trim() !== '' ? raw.trim() : join(homedir(), '.dsh')
}

/** Directory holding every installed pet. */
export function petsRoot() {
  return join(dshHome(), 'pets')
}

/** Directory holding the user-supplied Live2D runtime files. */
export function runtimeDir() {
  return join(petsRoot(), '.runtime')
}

/** Package root of this plugin (lib/ -> package root), resolved once. */
let packageRoot
export function pluginRoot() {
  packageRoot ??= fileURLToPath(new URL('..', import.meta.url))
  return packageRoot
}

/** Plain JSON read that never throws. */
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Read the pet's language overrides: `<pet>/locale/<lang>.json`.
 *
 * The file is keyed by its own name (`en` -> `locale/en.json`). Only display
 * text lives in it: display name, description, lines and the labels of slots,
 * options, motions and expressions. Identity fields (slot ids, option labels,
 * `looksByPhase` / relation values, everything the browser half compares by
 * string equality or stores in a save) are never in an overlay; the browser half
 * only swaps the text it renders, so settings and history keep working.
 *
 * A missing directory, an unreadable file or a non-object value means this pet
 * simply has no overlay for that language. File names follow the same
 * [A-Za-z0-9_-] rule as pet path segments; readdir order is sorted so the
 * catalog JSON is deterministic.
 */
function readPetLocales(dir) {
  const locales = {}
  let names
  try {
    names = readdirSync(join(dir, 'locale')).sort()
  } catch {
    return locales
  }
  for (const name of names) {
    const ext = extname(name)
    if (ext !== '.json') continue
    const language = name.slice(0, -ext.length)
    if (!/^[A-Za-z0-9_-]+$/.test(language)) continue
    const parsed = readJson(join(dir, 'locale', name))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    locales[language] = parsed
  }
  return locales
}

/** Safe relative path: no absolute paths, no backslashes, no traversal, plain segments. */
export function safeRel(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const value = raw.trim()
  if (value.includes('\\') || /^[a-z][a-z0-9+.-]*:/i.test(value) || /^[\\/]/.test(value)) return undefined
  const segments = value.split('/').filter((segment) => segment !== '')
  if (segments.length === 0) return undefined
  if (segments.some((segment) => segment === '.' || segment === '..' || !/^[A-Za-z0-9._-]+$/.test(segment))) return undefined
  return segments.join('/')
}

/**
 * The reference closure of one Cubism model3.json — exactly the files the
 * asset route may serve for the pet that declares it.
 */
export function modelClosure(model3) {
  const out = new Set()
  if (typeof model3 !== 'object' || model3 === null) return out
  const refs = model3.FileReferences
  if (typeof refs !== 'object' || refs === null) return out
  const push = (raw) => {
    const safe = safeRel(raw)
    if (safe !== undefined) out.add(safe)
  }
  if (refs.Moc !== undefined) push(refs.Moc)
  if (Array.isArray(refs.Textures)) refs.Textures.forEach(push)
  for (const key of ['Physics', 'Pose', 'DisplayInfo', 'UserData']) if (refs[key] !== undefined) push(refs[key])
  if (Array.isArray(refs.Expressions)) {
    for (const expression of refs.Expressions) {
      if (typeof expression === 'object' && expression !== null) push(expression.File)
    }
  }
  if (typeof refs.Motions === 'object' && refs.Motions !== null) {
    for (const motions of Object.values(refs.Motions)) {
      if (!Array.isArray(motions)) continue
      for (const motion of motions) {
        if (typeof motion === 'object' && motion !== null) push(motion.File)
      }
    }
  }
  return out
}

/**
 * Validate a pet's declared dress-up slots.
 *
 * Anything malformed is dropped rather than passed on: the browser half renders
 * these straight into buttons, so a slot without an id, or an option without an
 * expression, would produce a dead control. An empty result simply means the pet
 * has no dress-up panel, which is the right outcome for a model that needs none.
 */
/**
 * Validate a procedural sweep.
 *
 * A sweep drives model parameters from a generated curve instead of from a
 * baked motion. Only the channels the pet actually names are kept, so a typo in
 * one axis cannot silently produce a stationary hand.
 */
function normaliseSweep(raw) {
  if (typeof raw !== 'object' || raw === null) return null
  const axes = {}
  for (const key of ['x', 'y', 'z', 'rz']) {
    if (typeof raw[key] === 'string' && raw[key].trim() !== '') axes[key] = raw[key].trim()
  }
  if (Object.keys(axes).length === 0) return null
  const num = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
  return {
    ...axes,
    ampX: num(raw.ampX, 16),
    ampY: num(raw.ampY, 8),
    ampZ: num(raw.ampZ, 6),
    // One full trace of the loop, in milliseconds. The pen never lifts: the
    // path closes on itself, which is what makes it read as flowing rather
    // than as a series of strokes being snapped back to the margin.
    loopMs: num(raw.loopMs, 2600),
    // Optional slow drift, so a long-running loop does not look pinned to one
    // spot. 0 keeps it a pure closed curve.
    driftMs: num(raw.driftMs, 0),
    driftY: num(raw.driftY, 0),
  }
}

function normaliseSlots(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const slot of raw) {
    if (typeof slot !== 'object' || slot === null) continue
    const id = typeof slot.id === 'string' ? slot.id.trim() : ''
    if (id === '') continue
    const options = []
    for (const option of Array.isArray(slot.options) ? slot.options : []) {
      if (typeof option !== 'object' || option === null) continue
      // An option may need SEVERAL expressions: this model's 白魔爪 is
      // 魔爪换色 layered on 桌面粉魔爪, and the recolour alone renders nothing
      // because there is no claw to recolour. Accept either shape so a pet can
      // write the common single case without an array.
      const raw = Array.isArray(option.expressions)
        ? option.expressions
        : (typeof option.expression === 'string' ? [option.expression] : [])
      const expressions = []
      for (const name of raw) {
        if (typeof name !== 'string') continue
        const trimmed = name.trim()
        if (trimmed !== '' && !expressions.includes(trimmed)) expressions.push(trimmed)
      }
      // An option may also drive a MOTION, because some of this model's actions
      // sit at the same level as an expression: 吹泡泡糖 belongs with the mouth,
      // 掏出手机 and 挤番茄酱 with the hand. `requires` lists expressions that must
      // be on for the action to make sense (挤番茄酱 needs 蛋包饭 first).
      const motion = typeof option.motion === 'string' && option.motion.trim() !== ''
        ? option.motion.trim()
        : null
      const requires = []
      for (const name of Array.isArray(option.requires) ? option.requires : []) {
        if (typeof name === 'string' && name.trim() !== '' && !requires.includes(name.trim())) {
          requires.push(name.trim())
        }
      }
      // Slots this option must RESET. 写本本 is a right-hand action that needs the
      // left hand empty first, and "empty" is another slot's choice, so the
      // option has to be able to clear it.
      const clears = []
      for (const id of Array.isArray(option.clears) ? option.clears : []) {
        if (typeof id === 'string' && id.trim() !== '' && !clears.includes(id.trim())) clears.push(id.trim())
      }
      // A SWEEP is an animation this plugin generates, for parameters the model
      // left unanimated. This model ships 点菜手X/Y/Z (pointX/pointY/pointY2) with
      // a ±30 range and NOTHING driving them — the author meant the hand to
      // follow the mouse and never wired it up. Writing a curve per frame turns
      // them into a hand that actually writes on the tablet.
      // Options that cannot be worn together, named by their LABEL. 吐魂 and
      // 吹泡泡糖 write different parameters, so nothing in the engine stops them
      // overlapping — but the soul leaving the mouth on top of a bubble-gum
      // pucker is one mouth doing two things.
      const conflicts = []
      for (const label of Array.isArray(option.conflicts) ? option.conflicts : []) {
        if (typeof label === 'string' && label.trim() !== '' && !conflicts.includes(label.trim())) {
          conflicts.push(label.trim())
        }
      }
      // Pairs and breaks, for options that travel with (or rule out) another
      // slot's choice: 喵喵手 only makes sense with the cat sticker on, and any
      // other hand pose means the sticker should come off.
      const pairs = {}
      if (typeof option.pairs === 'object' && option.pairs !== null) {
        for (const [slotId, label] of Object.entries(option.pairs)) {
          if (typeof slotId === 'string' && typeof label === 'string' && label !== '') pairs[slotId] = label
        }
      }
      const breaks = []
      for (const label of Array.isArray(option.breaks) ? option.breaks : []) {
        if (typeof label === 'string' && label.trim() !== '' && !breaks.includes(label.trim())) breaks.push(label.trim())
      }
      const sweep = normaliseSweep(option.sweep)
      // Fidget weighting. Most of the time the mouth should simply be normal,
      // and a couple of options should never come up on their own at all, so the
      // idle fidget needs more than a uniform draw.
      const fidgetOff = option.fidget === false
      const fidgetWeight = typeof option.fidgetWeight === 'number' && option.fidgetWeight > 0
        ? option.fidgetWeight
        : 1
      if (expressions.length === 0 && motion === null && sweep === null) continue
      options.push({
        label: typeof option.label === 'string' && option.label !== ''
          ? option.label
          : (expressions[0] ?? motion),
        expressions,
        ...(motion === null ? {} : { motion }),
        ...(requires.length === 0 ? {} : { requires }),
        ...(clears.length === 0 ? {} : { clears }),
        ...(sweep === null ? {} : { sweep }),
        ...(conflicts.length === 0 ? {} : { conflicts }),
        ...(Object.keys(pairs).length === 0 ? {} : { pairs }),
        ...(breaks.length === 0 ? {} : { breaks }),
        ...(fidgetOff ? { fidget: false } : {}),
        ...(fidgetWeight === 1 ? {} : { fidgetWeight }),
      })
    }
    if (options.length === 0) continue
    out.push({
      id,
      label: typeof slot.label === 'string' && slot.label !== '' ? slot.label : id,
      none: typeof slot.none === 'string' && slot.none !== '' ? slot.none : '无',
      // How strongly the idle fidget should prefer leaving this slot alone.
      // The mouth sets it high so the pet mostly looks normal.
      ...(typeof slot.fidgetNone === 'number' && slot.fidgetNone > 0 ? { fidgetNone: slot.fidgetNone } : {}),
      options,
    })
  }
  return out
}

/**
 * 名字里带这些字的部件算"头"：作者在 cdi3 里给每个部件起了中文名
 * （`Part46` = 脸蛋、`Part57/58` = 眼睛、`Part14` = 头发、`Part45/68` = 耳朵…）。
 */
const HEAD_PART_NAME_HINTS = /头|脸|面|眼|眉|嘴|耳|发|eye|face|hair|head|ear|brow|mouth|cheek|nose/i

/**
 * 名字里带这些字的部件算"尾巴/翅膀"（这只宠物有 15 个：狐狸尾 / 猫尾 / 狼尾 / 大翅膀…，
 * 都是可换的配件，同一时刻只有一个是显形的）。
 */
const TAIL_PART_NAME_HINTS = /尾|鳍|翅|翼|fin|tail|wing/i

/**
 * 从 cdi3 里按名字挑部件。
 *
 * 为什么要读 cdi3：摸头/摸尾巴要知道"哪些 drawable 是头、是尾巴"。原来浏览器半区用的是
 * 写死的英文正则（`face|eye|mouth|…`），而这只模型的 drawable id 是 `Part46` 这种 ——
 * **一个都匹配不上**，于是判定静默退化成"点哪都算头"。作者自己的中文名才是权威分类。
 *
 * @returns {string[]} 部件 id；没有 cdi3 或没挑到就是空数组（浏览器半区会退回旧行为）。
 */
function readPartsMatching(dir, modelPath, hints) {
  try {
    const base = modelPath.replace(/\.model3\.json$/i, '')
    const file = findCdi3(dir, base)
    if (file === undefined) return []
    const cdi3 = readJson(file)
    const parts = cdi3?.Parts
    if (!Array.isArray(parts)) return []
    const out = []
    for (const part of parts) {
      if (part === null || typeof part !== 'object') continue
      const id = typeof part.Id === 'string' ? part.Id : undefined
      if (id === undefined || id === '') continue
      const name = typeof part.Name === 'string' ? part.Name : ''
      if (!hints.test(name) && !hints.test(id)) continue
      out.push(id)
    }
    return out
  } catch {
    return []
  }
}

/**
 * 找 cdi3.json。
 *
 * 它**不在** model3.json 的引用里（那是 Cubism Editor 的元数据，运行时不读），所以只能
 * 按约定找：与模型同名的 `<base>.cdi3.json` 优先，其次模型旁边、再其次宠物目录和它的
 * 直接子目录 —— 这只宠物就放在 `model/` 子目录里，只在根目录找会一个都挑不到。
 */
function findCdi3(dir, base) {
  const direct = [join(dir, base + '.cdi3.json'), join(dir, 'model', base + '.cdi3.json')]
  for (const file of direct) {
    if (existsSync(file)) return file
  }
  const roots = [dir]
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== 'node_modules') roots.push(join(dir, entry.name))
    }
  } catch {
    /* 读不了就只用 dir 本身 */
  }
  for (const root of roots) {
    try {
      const hit = readdirSync(root).find((name) => name.toLowerCase().endsWith('.cdi3.json'))
      if (hit !== undefined) return join(root, hit)
    } catch {
      /* 跳过读不了的目录 */
    }
  }
  return undefined
}

/**
 * 互动反应候选：一串标签（动作的中文名，或表情名）。非字符串/空的都丢掉。
 */
function readReactionList(value) {
  return Array.isArray(value) ? value.filter((name) => typeof name === 'string' && name !== '') : []
}

/**
 * 部件 id → 作者给的中文名（`Part46` → `脸蛋`）。
 *
 * 诊断用（`drawableTable()`）：把 drawable 归到有意义的部件名下，才能一眼看出
 * "她身上真正在画尾巴的是哪个 drawable" —— 光看 `ArtMesh123` 是认不出来的。
 */
function readPartNames(dir, modelPath) {
  try {
    const base = modelPath.replace(/\.model3\.json$/i, '')
    const file = findCdi3(dir, base)
    if (file === undefined) return {}
    const parts = readJson(file)?.Parts
    if (!Array.isArray(parts)) return {}
    const out = {}
    for (const part of parts) {
      if (part === null || typeof part !== 'object') continue
      if (typeof part.Id !== 'string' || typeof part.Name !== 'string') continue
      if (part.Name !== '') out[part.Id] = part.Name
    }
    return out
  } catch {
    return {}
  }
}

/**
 * 气泡键（互动/问候）与相位键。
 *
 * **必须与客户端 `LINE_KEYS` / `PHASE_LINE_KEYS`、Rust 版 `BUBBLE_KEYS` / `PHASE_KEYS`
 * 逐项一致**：三处一起决定 catalog 里 `bubbles` 的形状与顺序。
 */
const BUBBLE_KEYS = ['greet', 'click', 'play', 'pat', 'tail', 'spin', 'reset', 'loadFailed']
const PHASE_KEYS = ['thinking', 'tool', 'waiting', 'asking', 'helper', 'queued', 'done', 'failed']
const VOICE_ID = /^[A-Za-z0-9_-]{1,64}$/
const AUDIO_FILE = /\.(mp3|wav|ogg)$/i

/**
 * 宠物自带的声音清单（`live2d.voices`）。
 *
 * ```jsonc
 * "voices": [{ "id": "greet-1", "name": "问候 1", "file": "voice/greet-1.mp3" }]
 * ```
 *
 * 只收**文件真实存在**的条目：缺文件的 id 会让面板出现"选了却没声"的卡。`file` 走
 * `safeRel`（不含 `..`/绝对路径），服务时再按宠物目录做一次包含检查。
 */
function readVoices(dir, raw) {
  const voices = []
  if (!Array.isArray(raw)) return voices
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!VOICE_ID.test(id) || voices.some((voice) => voice.id === id)) continue
    const file = safeRel(item.file)
    if (file === undefined || !AUDIO_FILE.test(file) || !existsSync(join(dir, file))) continue
    const name = typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : id
    voices.push({ id, name, file })
  }
  return voices
}

/** 一条气泡卡片：`{ text, sound? }`；也接受老格式的纯字符串。 */
function normaliseBubble(item) {
  if (typeof item === 'string') {
    const text = item.trim()
    return text === '' ? undefined : { text }
  }
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined
  const text = typeof item.text === 'string' ? item.text.trim() : ''
  const hasSound = typeof item.sound === 'string' && item.sound !== ''
  const silent = item.sound === null
  if (text === '' && !hasSound && !silent) return undefined
  const out = { text }
  if (hasSound) out.sound = item.sound
  else if (silent) out.sound = null
  return out
}

/**
 * `live2d.bubbles`（新格式）→ 规范化气泡表；没有这个字段时按老的 `lines` 派生。
 *
 * 形状：
 * ```jsonc
 * "bubbles": {
 *   "greet": [{ "text": "你好呀", "sound": "greet-1" }],
 *   "phase": { "done": { "text": "搞定！", "sound": "phase-done" } }
 * }
 * ```
 * 相位可以**只有声音没有文本**（`{ "text": "", "sound": "phase-done" }`），因为相位的
 * 提示音与气泡现在是一张卡；`sound: null` 表示显式无声（压过宠物默认）。
 */
function readBubbles(block) {
  const raw = typeof block.bubbles === 'object' && block.bubbles !== null && !Array.isArray(block.bubbles)
    ? block.bubbles : {}
  const lines = typeof block.lines === 'object' && block.lines !== null ? block.lines : {}
  const bubbles = {}
  for (const key of BUBBLE_KEYS) {
    const source = Array.isArray(raw[key])
      ? raw[key]
      : Array.isArray(lines[key]) ? lines[key].map((text) => ({ text })) : []
    bubbles[key] = source.map(normaliseBubble).filter((item) => item !== undefined)
  }
  const rawPhase = typeof raw.phase === 'object' && raw.phase !== null && !Array.isArray(raw.phase) ? raw.phase : {}
  const linesPhase = typeof lines.phase === 'object' && lines.phase !== null ? lines.phase : {}
  bubbles.phase = {}
  for (const key of PHASE_KEYS) {
    const explicit = Object.hasOwn(rawPhase, key)
    const item = normaliseBubble(explicit ? rawPhase[key] : linesPhase[key])
    if (item !== undefined) bubbles.phase[key] = item
  }
  return bubbles
}

/**
 * 声音库 = 随包声音（`live2d.voices`，只读）+ 用户上传（`$DSH_HOME/pet-sounds/`）。
 *
 * 客户端只认 id 与显示名；播放地址由 `/sound-file/<pet>/<id>` 统一给。
 * `builtin: true` 的条目**不可删除/替换** —— 升级时会覆盖整个宠物目录，用户改的会丢。
 */
function soundLibraryFor(petId, voices) {
  const sounds = voices.map((voice) => ({ id: voice.id, name: voice.name, builtin: true }))
  for (const entry of listLibrarySounds(dshHome(), petId)) {
    const item = { id: entry.id, name: entry.name, builtin: false }
    if (entry.phase !== undefined) item.phase = entry.phase
    sounds.push(item)
  }
  return sounds
}

/** Scan one pet directory into a catalog entry, or undefined when unusable. */
export function scanPet(dir, id) {
  const manifestFile = join(dir, 'pet.json')
  if (!existsSync(manifestFile)) return undefined
  const manifest = readJson(manifestFile)
  if (manifest === undefined || typeof manifest !== 'object' || manifest === null) return undefined
  if (manifest.renderer !== 'live2d') return undefined
  const block = manifest.live2d
  if (typeof block !== 'object' || block === null) return undefined
  const modelPath = safeRel(block.model)
  if (modelPath === undefined || !modelPath.endsWith('.model3.json')) return undefined
  const modelFile = join(dir, modelPath)
  if (!existsSync(modelFile)) return undefined
  const model3 = readJson(modelFile)
  if (model3 === undefined) return undefined
  const closure = modelClosure(model3)
  if (closure.size === 0) return undefined
  // The model descriptor itself rides the same route: the browser fetches it
  // first, then every file it names, so it belongs in the servable set.
  closure.add(modelPath)

  // Labels/categories are optional host-only metadata shipped beside the
  // manifest ('catalog.json'); the authoritative motion/expression lists
  // always come from the model itself, so a pet without one still lists
  // everything, just with the model's own names.
  const labels = readJson(join(dir, 'catalog.json')) ?? {}
  const labelFor = (kind, key) => {
    const list = labels[kind]
    if (!Array.isArray(list)) return undefined
    const hit = list.find((entry) => entry !== null && typeof entry === 'object' && entry.key === key)
    return hit === undefined ? undefined : hit
  }

  // Every motion entry carries its own duration and loop flag, read from the
  // motion3.json the model references. The browser half needs both: the
  // engine refuses to restart a still-active group+index, and a motion
  // flagged Loop never emits motionFinish — so playback has to be driven by
  // the model's own timing instead of by that event alone.
  const motions = []
  const motionGroups = model3.FileReferences?.Motions
  if (typeof motionGroups === 'object' && motionGroups !== null) {
    for (const [group, list] of Object.entries(motionGroups)) {
      if (!Array.isArray(list) || list.length === 0) continue
      const meta = labelFor('motions', group)
      const items = list.map((entry, index) => {
        const file = typeof entry === 'object' && entry !== null ? safeRel(entry.File) : undefined
        const motionMeta = file === undefined ? undefined : readJson(join(dir, file))
        const rawDuration = motionMeta?.Meta?.Duration
        // Every parameter the motion writes. The browser half needs this to
        // clean up after a one-shot action: a motion such as 吹泡泡糖 drives
        // its own mouth/pose parameters that the idle loop does NOT drive, so
        // once the motion stops its last written value stays on the model
        // forever unless something puts it back ("泡泡吹完嘴没还原").
        const params = []
        const curves = motionMeta?.Curves
        if (Array.isArray(curves)) {
          for (const curve of curves) {
            if (curve?.Target === 'Parameter' && typeof curve.Id === 'string' && curve.Id !== '') {
              params.push(curve.Id)
            }
          }
        }
        return {
          index,
          duration: typeof rawDuration === 'number' && rawDuration > 0 ? Math.round(rawDuration * 1000) : 0,
          loop: motionMeta?.Meta?.Loop === true,
          params,
        }
      })
      motions.push({
        group,
        count: items.length,
        label: meta?.label ?? group,
        category: meta?.category ?? 'action',
        items,
      })
    }
  }

  const expressions = []
  const expressionRefs = model3.FileReferences?.Expressions
  if (Array.isArray(expressionRefs)) {
    for (const reference of expressionRefs) {
      if (typeof reference !== 'object' || reference === null) continue
      const expressionName = typeof reference.Name === 'string' && reference.Name !== '' ? reference.Name : reference.File
      if (typeof expressionName !== 'string') continue
      const meta = labelFor('expressions', expressionName)
      // Ship each expression's own parameter writes.
      //
      // The engine's expression pipeline loads the file correctly (44
      // definitions, the right parameter count, weight 1) but never actually
      // moves a parameter, so nothing it plays is visible. The browser half
      // therefore applies these values itself through the same parameter
      // machinery it already uses for motions — which also gives the UI the
      // per-expression data it needs to work out which effects conflict.
      const file = safeRel(reference.File)
      const params = []
      if (file !== undefined) {
        let parsed
        try {
          parsed = readJson(join(dir, file))
        } catch {
          parsed = undefined
        }
        if (Array.isArray(parsed?.Parameters)) {
          for (const parameter of parsed.Parameters) {
            if (typeof parameter?.Id !== 'string' || parameter.Id === '') continue
            const value = Number(parameter.Value)
            if (!Number.isFinite(value)) continue
            const blend = parameter.Blend === 'Multiply' ? 'Multiply'
              : parameter.Blend === 'Overwrite' ? 'Overwrite' : 'Add'
            params.push({ id: parameter.Id, value, blend })
          }
        }
      }
      expressions.push({
        name: expressionName,
        label: meta?.label ?? expressionName,
        category: meta?.category ?? 'other',
        file: file ?? '',
        params,
      })
    }
  }

  // 语言覆盖层只读一次：目录里每多一个语言就多一次 readdir + parse，而这份目录
  // 在 catalog 里、也在声音清单里都要用。
  const locales = readPetLocales(dir)
  // 随包声音（只读，来自 pet.json）与气泡表（新格式，缺省时按 lines 派生）。
  const voices = readVoices(dir, block.voices)
  const bubbles = readBubbles(block)

  return {
    id,
    displayName: typeof manifest.displayName === 'string' && manifest.displayName !== '' ? manifest.displayName : id,
    description: typeof manifest.description === 'string' ? manifest.description : '',
    // Optional display-text overrides shipped beside the manifest (see readPetLocales).
    locales,
    scale: typeof block.scale === 'number' && block.scale > 0 && block.scale <= 10 ? block.scale : 1,
    // The manifest's phase -> motion-group / expression maps (same keys the
    // catalog uses), so the browser half can retarget session phases per pet.
    motionsByPhase: typeof block.motions === 'object' && block.motions !== null ? block.motions : {},
    // Per-motion playback policy (hold / reset / prepend) declared by the pet.
    // See the browser half's motion controller: a model whose motion3.json all
    // say "Loop": true cannot express "play once and hold the pose" or "clean
    // up the mouth afterwards" on its own, so the pet says it here.
    motionOptions: typeof block.motionOptions === 'object' && block.motionOptions !== null ? block.motionOptions : {},
    expressionsByPhase: typeof block.expressions === 'object' && block.expressions !== null ? block.expressions : {},
    // Mutually exclusive dress-up slots. Several of the model's expressions are
    // switches for the same thing (three pairs of glasses, three stickers), so
    // the pet declares which may not be worn together; the browser half turns
    // that into a one-choice-per-slot panel.
    expressionSlots: normaliseSlots(block.expressionSlots),
    // Session phase -> a whole LOOK expressed in slot vocabulary
    // ({ whale: "头顶鲸", lhand: "画笔" }), so a phase drives several slots at
    // once instead of a single expression.
    looksByPhase: typeof block.looksByPhase === 'object' && block.looksByPhase !== null ? block.looksByPhase : {},
    // motion group -> { slotId: [acceptable option labels] }. A motion whose
    // premise is missing (a selfie with no phone out, a spray with no whale)
    // must not play at all, from ANY path: the panel, a fidget or a phase.
    motionGuards: typeof block.motionGuards === 'object' && block.motionGuards !== null ? block.motionGuards : {},
    // 头部 / 尾巴部件（部件 id）：摸头、摸尾巴按这些部件的**真实几何**判定。
    // 空数组 = 没 cdi3 或没挑到，浏览器半区退回旧行为。
    headParts: readPartsMatching(dir, modelPath, HEAD_PART_NAME_HINTS),
    tailParts: readPartsMatching(dir, modelPath, TAIL_PART_NAME_HINTS),
    // 部件 id → 中文名（诊断用，见客户端 drawableTable()）。
    partNames: readPartNames(dir, modelPath),
    // 台词：宠物自己的声音（问候 / 点击 / 摸头 / 摸尾巴 / 转晕 / 归位 / 每个相位）。
    // 用户能在设置里逐条改，改过的存浏览器；这里是**默认值**。
    lines: typeof block.lines === 'object' && block.lines !== null ? block.lines : {},
    // 气泡卡片（文本 + 声音 id），客户端按它渲染/播放；老的 `lines` 仍下发一份给旧客户端。
    bubbles,
    // 随包声音（id / 显示名 / 相对路径）；服务时按 id 查表，不拼路径。
    voices,
    // 声音库（随包 + 用户）：面板「声音」页签与设置里的选择器都用这一份。
    // 注意与下面的 `sounds` 区分：那个是**相位音符**（sine），老契约，不动。
    soundLibrary: soundLibraryFor(id, voices),
    // null 表示旧宠物没有声明提示音，浏览器半区才使用内置兜底。
    sounds: typeof block.sounds === 'object' && block.sounds !== null && !Array.isArray(block.sounds) ? block.sounds : null,
    // 互动反应候选（标签：动作的中文名或表情名）。摸头 / 摸尾巴 / 转晕各一组。
    patReactions: readReactionList(block.patReactions),
    tailReactions: readReactionList(block.tailReactions),
    spinReactions: readReactionList(block.spinReactions),
    // 摸鱼默认盯哪几个槽位。以前这六个是**写死在浏览器半区**的（"宠物自己的身子"），
    // 但宠物作者（和用户）会想改：这只宠物把「自拍」也放进了摸鱼池。写在这里之后，
    // "默认集合"也成了宠物自己声明的东西，用户加的槽位照样覆盖在上面。
    fidgetSlots: Array.isArray(block.fidgetSlots) ? block.fidgetSlots.filter((id) => typeof id === 'string') : [],
    // Motion groups that belong to the SLOT menu rather than the 动作 tab.
    // 掏出手机 and 吹泡泡糖 are slot choices now; listing them twice made the
    // same thing reachable two ways, and the tab copy could not hold a pose.
    hiddenMotions: Array.isArray(block.hiddenMotions) ? block.hiddenMotions.filter((m) => typeof m === 'string') : [],
    translate: {
      x: typeof block.translate?.x === 'number' ? block.translate.x : 0,
      y: typeof block.translate?.y === 'number' ? block.translate.y : 0,
    },
    dir,
    modelPath,
    modelUrl: API + '/asset/' + encodeURIComponent(id) + '/' + modelPath.split('/').map(encodeURIComponent).join('/'),
    closure,
    motions,
    expressions,
  }
}

/**
 * 随包宠物 pet.json 的**历史内容指纹**（SHA-256），一份一行。
 *
 * 只为一件事存在：认出"用户宠物目录里那份是我们**某一次发出去的**原样副本"。
 * 认出来才敢升级（`syncBundledPet`），认不出来就一个字都不碰。
 *
 * 为什么必须从 git 历史里现算、不能手抄：抄错一位的两种后果都是静默的 ——
 * 要么永远不升级（老用户拿不到新的默认值），要么把用户自己改过的副本覆盖掉。
 * 生成命令：`node tools/print-pet-hashes.mjs dsh-live2d-pet/pets/ds-whale-girl/pet.json --at <提交> --code`
 * （每份内容取它**最后**出现的那个提交，否则第一次安装与仓库当时状态对不上）。
 *
 * 这是**冷启动**用的表：同步记录（`pets/.synced.json`）建立之后，判定就只看记录，
 * 这个表只在"目标没有记录"时才参与 —— 也就是所有老装机，以及第一次装新版本的人。
 * 因此每改一次随包宠物，都要把**改动之前那一版**的哈希补进来（改动之后那一版是目标，
 * 不需要进表）。
 */
const BUNDLED_PET_HASHES = {
  'ds-whale-girl': [
    // ef7fb1a：模型第一次随包分发（1.0.x，17 个槽位、5 个相位）
    '5421dee9d13ee60b91c341ab515bbef3fb8702a9791279c9a2f61124d4478b34',
    // 3f18b195：面板跟随宿主主题 + 自拍可配置
    '707049e3b8a05f3de5ddd49299bcb47fdd2ac1494209b7c710c1371be718bb27',
    // 9b62d727：自拍独立成槽、氛围拆三个、摸鱼不再擦掉手选
    '071a7bfe18b4882703a43f8a14dc7eded8d5aa08671dc3ecc4db220258e5be23',
    // 6c6b61e1（2.0.0）：把作者调好的值烘成宠物默认
    'e931e44a6589932688d7507b0d5e62ba4c0f9618492ec7fe644885117e61f12a',
    // 4b594ed3（2.2.0）：多接三个会话状态
    '88b86f32833882893e8ec10a9320bb4d9899a0211811d5a96544e4b97b804234',
    // 25c4d285（2.3.0 前）：台词 / 反应候选 / 摸鱼槽位
    '18840cd90fe70aa68632c45f77b4af1254595b5f963d261d2cbf34f6fbcaf579',
    // 35e5a395（3.0.0 前；只存在于 git 历史，未随任何 npm 版本发布）：自拍举手三条坑 + 反应收回默认 + 重锤先清冲突
    '310d56ee01913fadb2288d44b48c2c032d5e2da032d2206a0928b64ec6bd9268',
    // 811f8212（v2.3.3 / v2.3.4 随包）：撤回自拍举手那轮改动
    '767fb2f583365487058304cef09c36061dddaa252ea33342750c2764763f7fbe',
    // 0622d8fd（v3.0.0 发版）：桌面端随包分发 + 八条用户报的修复
    '184aa8cfa16ff32743f905550cb3eeda10fd82f2ae886e2a83250830224514c7',
    // 0b66c311（1.1.0 后半）：会话提示音（可上传）
    '31eb2a210d3d99d2f2d53462b8a074ae22209579f7b8fcaa41dd5516e0a861b3',
    // 1.1.1（给晕晕/开心兴奋等"整体换眼"的选项补互斥声明之前）
    'ee6e54afd8f5d2983fdc07306da4ddf12638e1b37985aa03beceb70135aa9aa4',
    // 1.1.2（英文语言覆盖层进入随包宠物之前）
    '3d05a44e0650527dd06e67ca922c9fd0034cfed4b5cc470b6d42561332b42d11',
    // 1.1.3（给随包宠物加配音之前；音频是新增文件，靠这一版触发同步下发）
    '2b39924be4f6a7d666e078ab549d236fd74acfa3525cf65694d471b9702d96b3',
    // 1.1.4（声音库与气泡卡片之前；英文覆盖层进了语音的那一版）
    '96a3e7959c9d6aea51ef52abc3fdcd6e9800c9878916ce59a4216f7dd1b49256',
  ],
}

/** 同步记录：哪个宠物是我们装的、装的是哪一版、装下去那份长什么样。 */
const SYNC_RECORD = '.synced.json'

/** 文件和 buffer 的 SHA-256（判定"这是不是我们发出去的原样"）。 */
function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/** 读同步记录；读不出来就当"没有"（老装机本来就没有）。 */
function readSyncRecord() {
  const parsed = readJson(join(petsRoot(), SYNC_RECORD))
  return parsed !== null && typeof parsed === 'object' ? parsed : {}
}

function writeSyncRecord(record) {
  mkdirSync(petsRoot(), { recursive: true })
  writeFileSync(join(petsRoot(), SYNC_RECORD), JSON.stringify(record, null, 2) + '\n')
}

/** 点分数字比较：'1.1.0' > '1.0.1'。非数字段（rc / beta）只取数字部分。 */
export function compareVersions(a, b) {
  const parts = (raw) => String(raw ?? '').split('.').map((piece) => {
    const n = Number.parseInt(piece, 10)
    return Number.isFinite(n) ? n : 0
  })
  const left = parts(a)
  const right = parts(b)
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const one = left[i] ?? 0
    const two = right[i] ?? 0
    if (one !== two) return one > two ? 1 : -1
  }
  return 0
}

/** 这份宠物目录里的 pet.json 是不是"某一次随包发出去的原样"。 */
function isPristineBundledManifest(petId, manifestPath, fingerprints) {
  let hash
  try {
    hash = sha256(readFileSync(manifestPath))
  } catch {
    return false
  }
  return (fingerprints[petId] ?? []).includes(hash)
}

/**
 * 把随包宠物装进用户的宠物目录，并在**确实是我们装的那份**过期时更新它。
 *
 * 以前宠物是仓库里单独一份，装插件的人还得自己再拷一次 —— 从插件市场装完
 * 「看不见宠物」就是这么来的（插件包里有代码，没有模型）。
 *
 * 为什么模型能随包、Cubism Core 不能：模型是 CC BY-NC-SA 4.0，且 Live2D 作者
 * 已明确授权本项目转载与开源（见 pets/ds-whale-girl/LICENSE）；Core 是 Live2D Inc.
 * 的专有软件，只允许从官方渠道取，所以它走 CDN 兜底那条路。
 *
 * **升级这一半是补上的**（原来只有"目标不存在才拷"）：插件目录会随
 * `dsh plugin add` / npm 更新，用户的宠物目录不会 —— 于是宠物**自己的默认值
 * 永远停在装它的那一天**。25c4d285 往 pet.json 里加的那批（台词 / 互动反应候选 /
 * 摸鱼槽位 / 新增的三个相位）就这么一直没到过老用户的桌面，症状是"互动只有台词
 * 不演反应、相位不弹台词、装扮少三个槽位"，而且**看起来完全像插件的 bug**。
 *
 * 三条判定，缺一条都会变成"静默覆盖用户数据"：
 *   1. 目标不存在 → 装一份（并把版本与内容指纹记进 `pets/.synced.json`）；
 *   2. 目标就是我们上次装下去的那一份（**内容指纹**对得上）→ 整份更新；
 *   3. 用户动过（指纹对不上）→ **一个字都不碰**。
 *
 * 第 2 条在冷启动时（记录出现之前装的副本）靠 `BUNDLED_PET_HASHES` 认人：
 * 内容与历史上任何一次随包分发**逐字节相同**才升级。改过名字/槽位/任何东西的副本
 * 哈希必然不同，所以"用户自己改过的宠物永远优先，绝不覆盖"这条没有被削弱。
 */
export function installBundledPets(options = {}) {
  const bundled = join(pluginRoot(), 'pets')
  if (!existsSync(bundled)) return
  // 冷启动指纹表可以被注入：测试要造一份"我们以前发过的旧副本"，但测试**不能**
  // 依赖生产表里的具体哈希（那样改一次表就得改测试，而且改错了也没人发现）。
  const fingerprints = options.fingerprints ?? BUNDLED_PET_HASHES
  let names = []
  try {
    names = readdirSync(bundled).filter((entry) => !entry.startsWith('.'))
  } catch {
    return
  }
  const record = readSyncRecord()
  const notes = []
  let dirty = false
  for (const name of names) {
    const source = join(bundled, name)
    const target = join(petsRoot(), name)
    try {
      if (!statSync(source).isDirectory()) continue
      const manifestPath = join(source, 'pet.json')
      if (!existsSync(manifestPath)) continue
      const version = String(readJson(manifestPath)?.version ?? '')
      const targetManifest = join(target, 'pet.json')

      if (!existsSync(target)) {
        mkdirSync(dirname(target), { recursive: true })
        cpSync(source, target, { recursive: true })
        record[name] = { version, hash: sha256(readFileSync(targetManifest)) }
        dirty = true
        continue
      }

      const synced = record[name]
      const same = existsSync(targetManifest) ? sha256(readFileSync(targetManifest)) : undefined
      const ours = (synced !== undefined && synced.hash === same)
        || isPristineBundledManifest(name, targetManifest, fingerprints)
      if (!ours) {
        // 用户自己改过：不动它。**要说出来** —— 沉默地不升级，用户看到的是
        // "插件更新了但没有任何变化"，比报错更难查。
        if (compareVersions(version, readJson(targetManifest)?.version) > 0) {
          notes.push(name + '：宠物目录里这份被改过，跳过更新（随包版本 ' + version
            + '，本地 ' + String(readJson(targetManifest)?.version ?? '?') + '）')
        }
        continue
      }
      // **升级与否只看内容**，不看版本号：版本号是宠物自己声明的，随包那份在同一个
      // 版本号下改过（补默认值就是这么发生的），只比版本号会让这次修订永远发不出去。
      // 反过来，"版本相同 + 内容相同"在这里就短路了，不会做无谓的整份重写。
      const bundledHash = sha256(readFileSync(manifestPath))
      if (same === bundledHash) continue

      // cpSync 是逐文件覆盖 —— 用户额外放进去的文件（自己的贴图、备注）不在随包
      // 那份里，所以留得住。
      // 「原先」那个版本号要**在覆盖之前**读：覆盖之后再读只会读到新的，日志就成了
      // "更新到 1.1.0（原先 1.1.0）"（第一次跑就写成了这样）。
      const was = String(readJson(targetManifest)?.version ?? '?')
      cpSync(source, target, { recursive: true })
      record[name] = { version, hash: bundledHash }
      dirty = true
      notes.push(name + '：宠物默认值更新到 ' + version + '（原先 ' + was + '）')
    } catch {
      /* 只读文件系统之类：让用户自己拷，别让整个目录扫描失败 */
    }
  }
  if (dirty) {
    try {
      writeSyncRecord(record)
    } catch {
      /* 记录写不进去只影响"下次少一次判定"，不影响这次已经装好的宠物 */
    }
  }
  if (notes.length > 0 && options.quiet !== true) {
    for (const note of notes) console.log('[live2d-pet] ' + note)
  }
}

/** Build the live catalog from disk (fresh per request, so installs are picked up). */
export function buildCatalog() {
  installBundledPets()
  const root = petsRoot()
  if (!existsSync(root)) return []
  let names = []
  try {
    names = readdirSync(root).filter((entry) => !entry.startsWith('.'))
  } catch {
    return []
  }
  names.sort()
  const pets = []
  for (const entry of names) {
    const dir = join(root, entry)
    try {
      if (!statSync(dir).isDirectory()) continue
    } catch {
      continue
    }
    const pet = scanPet(dir, entry)
    if (pet !== undefined) pets.push(pet)
  }
  return pets
}

/** realpath containment; a symlink escaping its root is refused. */
function contained(base, candidate) {
  try {
    const realBase = realpathSync(base)
    const realCandidate = realpathSync(candidate)
    return realCandidate === realBase || realCandidate.startsWith(realBase + sep) ? realCandidate : undefined
  } catch {
    return undefined
  }
}

function sendJson(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  response.writeHead(status, {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.byteLength),
  })
  response.end(body)
}

/** Weak validator from size + mtime. */
function weakEtag(stat) {
  return '"' + stat.size.toString(16) + '-' + Math.round(stat.mtimeMs).toString(16) + '"'
}

/** Serve one file with containment, size ceiling and revalidation. */
function serveFile(request, response, base, file, cap) {
  const resolved = contained(base, file)
  if (resolved === undefined) {
    response.writeHead(403)
    response.end()
    return
  }
  let stat
  try {
    stat = statSync(resolved)
    if (!stat.isFile()) throw new Error('not a file')
    if (stat.size > cap) {
      response.writeHead(413)
      response.end()
      return
    }
  } catch {
    response.writeHead(404)
    response.end()
    return
  }
  const etag = weakEtag(stat)
  if (request.headers['if-none-match'] === etag) {
    response.writeHead(304, { etag, 'cache-control': 'no-cache' })
    response.end()
    return
  }
  readFile(resolved).then((body) => {
    response.writeHead(200, {
      'content-type': MIME[extname(resolved).toLowerCase()] ?? 'application/octet-stream',
      'content-length': String(body.byteLength),
      'cache-control': 'no-cache',
      etag,
    })
    if (request.method === 'HEAD') {
      response.end()
      return
    }
    response.end(body)
  }, () => {
    response.writeHead(404)
    response.end()
  })
}

/** Loopback-only fence: the pet API never answers a non-local peer. */
function loopbackOnly(request) {
  const address = request.socket?.remoteAddress ?? ''
  return address === '' || address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** Split a request path into the segments after one known prefix. */
function segmentsAfter(pathname, prefix) {
  if (!pathname.startsWith(prefix + '/')) return undefined
  return pathname.slice(prefix.length + 1).split('/')
}

/** The catalog route (GET /api/live2d-pet/catalog). */
function catalogRoute() {
  return {
    kind: 'exact',
    path: API + '/catalog',
    handler: (request, response) => {
      if (!loopbackOnly(request)) {
        response.writeHead(403)
        response.end()
        return
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { allow: 'GET, HEAD' })
        response.end()
        return
      }
      sendJson(response, 200, {
        ok: true,
        coreUrl: API + '/runtime/live2dcubismcore.min.js',
        vendorUrl: API + '/runtime/live2d-vendor.js',
        pets: buildCatalog().map((pet) => ({
          id: pet.id,
          displayName: pet.displayName,
          description: pet.description,
          locales: pet.locales,
          modelUrl: pet.modelUrl,
          scale: pet.scale,
          translate: pet.translate,
          motionsByPhase: pet.motionsByPhase,
          expressionsByPhase: pet.expressionsByPhase,
          expressionSlots: pet.expressionSlots,
          looksByPhase: pet.looksByPhase,
          motionGuards: pet.motionGuards,
          headParts: pet.headParts,
          tailParts: pet.tailParts,
          partNames: pet.partNames,
          lines: pet.lines,
          bubbles: pet.bubbles,
          voices: pet.voices,
          soundLibrary: pet.soundLibrary,
          sounds: pet.sounds,
          patReactions: pet.patReactions,
          tailReactions: pet.tailReactions,
          spinReactions: pet.spinReactions,
          fidgetSlots: pet.fidgetSlots,
          hiddenMotions: pet.hiddenMotions,
          motionOptions: pet.motionOptions,
          motions: pet.motions,
          expressions: pet.expressions,
        })),
      })
    },
  }
}

/** The model reference-closure route (GET /api/live2d-pet/asset/<id>/<path>). */
function assetRoute() {
  return {
    kind: 'prefix',
    path: API + '/asset',
    handler: (request, response) => {
      if (!loopbackOnly(request)) {
        response.writeHead(403)
        response.end()
        return
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405)
        response.end()
        return
      }
      let pathname
      try {
        pathname = new URL(request.url ?? '/', 'http://pet.local').pathname
      } catch {
        response.writeHead(400)
        response.end()
        return
      }
      const segments = segmentsAfter(pathname, API + '/asset')
      if (segments === undefined || segments.length < 2) {
        response.writeHead(404)
        response.end()
        return
      }
      let id
      let rel
      try {
        id = decodeURIComponent(segments[0])
        rel = segments.slice(1).map(decodeURIComponent).join('/')
      } catch {
        response.writeHead(400)
        response.end()
        return
      }
      const pet = buildCatalog().find((candidate) => candidate.id === id)
      // The closure probe is a Set lookup on scan-time normalized paths, so a
      // crafted '..' / '.' segment can never match a real file.
      if (pet === undefined || !pet.closure.has(rel)) {
        response.writeHead(404)
        response.end()
        return
      }
      const ext = extname(rel).toLowerCase()
      const cap = ext === '.json' ? CAP_JSON : (ext === '.moc3' ? CAP_MODEL : CAP_IMAGE)
      serveFile(request, response, pet.dir, join(pet.dir, rel), cap)
    },
  }
}

/**
 * Live2D 官方托管的 Cubism Core。
 *
 * 这份运行时是 Live2D 的专有软件，插件**不内置也不代下**（授权要求），但
 * **用户的机器可以从 Live2D 自己的 CDN 取** —— 官方 SDK 文档就是让使用者在页面里
 * 引这一行。取到之后缓存进 runtimeDir()，之后离线也能用。
 *
 * 有了这条兜底，从插件市场装完就能直接用，不必先去找 Cubism Core 放哪。
 */
const CORE_CDN = 'https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js'

/** 本地没有 Core 时：去 Live2D 官方 CDN 拿一份，顺手缓存到本地。 */
async function fetchCoreFromCdn(response, cachePath) {
  try {
    const upstream = await fetch(CORE_CDN, { redirect: 'follow' })
    if (!upstream.ok) throw new Error('HTTP ' + upstream.status)
    const bytes = Buffer.from(await upstream.arrayBuffer())
    // 拿回来的必须真是一份 JS：否则多半是被网关/登录页替换了。
    if (bytes.length < 10000 || !bytes.includes('Live2DCubismCore')) {
      throw new Error('unexpected payload: ' + bytes.length + ' bytes')
    }
    try {
      mkdirSync(dirname(cachePath), { recursive: true })
      writeFileSync(cachePath, bytes)
    } catch {
      /* 缓存写不进去不影响这一次：直接把它发出去 */
    }
    response.writeHead(200, {
      'content-type': 'text/javascript; charset=utf-8',
      'content-length': String(bytes.length),
      'cache-control': 'public, max-age=86400',
      'x-live2d-core-source': 'cdn',
    })
    response.end(bytes)
  } catch (error) {
    sendJson(response, 502, {
      ok: false,
      error: 'cubism-core-unavailable',
      detail: String(error?.message ?? error),
      hint: 'Cubism Core 是 Live2D 的专有运行时，本插件不内置。可以让这台机器能访问 '
        + CORE_CDN + '，或自行下载后放到 ' + join(runtimeDir(), 'live2dcubismcore.min.js'),
    })
  }
}

/**
 * 声音库路由：`GET/POST/DELETE /api/live2d-pet/sounds/<petId>[/<soundId>]`。
 *
 *   * GET    列表（catalog 里已有一份，这里是改完之后的刷新口）
 *   * POST   无 id：新增（`{ base64, name? }`）
 *             有 id：替换内容（`{ base64 }`）或改名（`{ name }`）
 *   * DELETE 删除（只对用户声音；随包声音 403 —— 升级会重写宠物目录，删了也留不住）
 *
 * 与 `/sound`（旧的相位上传）共用同一套容器判据与"只收本机请求"的门槛。
 */
function soundsRoute(home) {
  return {
    kind: 'prefix',
    path: API + '/sounds',
    handler: async (request, response) => {
      const fail = (status, error) => sendJson(response, status, { ok: false, error })
      if (!loopbackOnly(request)) return fail(403, 'forbidden')
      let parts
      try {
        parts = segmentsAfter(new URL(request.url ?? '/', 'http://pet.local').pathname, API + '/sounds')?.map(decodeURIComponent)
      } catch {
        return fail(400, 'invalid-path')
      }
      if (parts === undefined || parts.length < 1 || parts.length > 2) return fail(404, 'not-found')
      const [petId, soundId] = parts
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(petId)
        || (soundId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(soundId))) return fail(404, 'not-found')
      const pet = buildCatalog().find((candidate) => candidate.id === petId)
      if (pet === undefined) return fail(404, 'not-found')
      const isBuiltin = (id) => pet.voices.some((voice) => voice.id === id)
      const respondList = () => {
        const next = buildCatalog().find((candidate) => candidate.id === petId) ?? pet
        return sendJson(response, 200, { ok: true, sounds: next.soundLibrary })
      }

      if (request.method === 'GET' || request.method === 'HEAD') {
        if (soundId !== undefined) return fail(405, 'method-not-allowed')
        return sendJson(response, 200, { ok: true, sounds: pet.soundLibrary })
      }

      if (request.method === 'DELETE') {
        if (soundId === undefined) return fail(405, 'method-not-allowed')
        const guard = mutationGuard(request, false)
        if (guard !== undefined) return fail(403, guard)
        if (isBuiltin(soundId)) return fail(403, 'builtin-sound')
        try {
          if (!deleteLibrarySound(home, petId, soundId)) return fail(404, 'not-found')
        } catch {
          return fail(500, 'write-failed')
        }
        return respondList()
      }

      if (request.method !== 'POST') return fail(405, 'method-not-allowed')
      const guard = mutationGuard(request, true)
      if (guard !== undefined) return fail(403, guard)
      if (soundId !== undefined && isBuiltin(soundId)) return fail(403, 'builtin-sound')
      const body = await readJsonBody(request, MAX_SOUND_BODY)
      if (body.error !== undefined) return fail(body.error === 'too-large' ? 413 : 400, body.error)
      const parsed = body.parsed
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return fail(400, 'bad-body')
      try {
        if (soundId === undefined) {
          const bytes = decodeSound(parsed.base64)
          if (bytes === undefined) return fail(400, 'invalid-audio')
          addLibrarySound(home, petId, parsed.name, bytes)
          return respondList()
        }
        if (parsed.base64 !== undefined) {
          const bytes = decodeSound(parsed.base64)
          if (bytes === undefined) return fail(400, 'invalid-audio')
          if (replaceLibrarySound(home, petId, soundId, bytes) === undefined) return fail(404, 'not-found')
          return respondList()
        }
        if (parsed.name !== undefined) {
          if (renameLibrarySound(home, petId, soundId, parsed.name) === undefined) return fail(404, 'not-found')
          return respondList()
        }
        return fail(400, 'bad-body')
      } catch (error) {
        if (String(error?.message) === 'too-many-sounds') return fail(409, 'too-many-sounds')
        return fail(500, 'write-failed')
      }
    },
  }
}

/** 声音字节：`GET /api/live2d-pet/sound-file/<petId>/<soundId>`。 */
function soundFileRoute(home) {
  return {
    kind: 'prefix',
    path: API + '/sound-file',
    handler: (request, response) => {
      if (!loopbackOnly(request)) {
        response.writeHead(403)
        response.end()
        return
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { allow: 'GET, HEAD' })
        response.end()
        return
      }
      let parts
      try {
        parts = segmentsAfter(new URL(request.url ?? '/', 'http://pet.local').pathname, API + '/sound-file')?.map(decodeURIComponent)
      } catch {
        response.writeHead(400)
        response.end()
        return
      }
      if (parts === undefined || parts.length !== 2) {
        response.writeHead(404)
        response.end()
        return
      }
      const [petId, soundId] = parts
      const pet = buildCatalog().find((candidate) => candidate.id === petId)
      if (pet === undefined) {
        response.writeHead(404)
        response.end()
        return
      }
      // 随包声音：按 id 查表拿相对路径，再交给 serveFile（它自己会做包含检查）。
      const voice = pet.voices.find((candidate) => candidate.id === soundId)
      if (voice !== undefined) {
        serveFile(request, response, pet.dir, join(pet.dir, voice.file), CAP_AUDIO)
        return
      }
      const sound = readLibrarySound(home ?? dshHome(), petId, soundId)
      if (sound === undefined) {
        response.writeHead(404)
        response.end()
        return
      }
      response.writeHead(200, {
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-type': sound.mime,
        'content-length': String(sound.bytes.length),
      })
      response.end(request.method === 'HEAD' ? undefined : sound.bytes)
    },
  }
}

/** The runtime route (user-supplied Cubism Core + plugin vendor bundle). */
function runtimeRoute() {
  const vendorBase = join(pluginRoot(), 'lib')
  const coreBase = runtimeDir()
  return {
    kind: 'prefix',
    path: API + '/runtime',
    handler: (request, response) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405)
        response.end()
        return
      }
      let pathname
      try {
        pathname = new URL(request.url ?? '/', 'http://pet.local').pathname
      } catch {
        response.writeHead(400)
        response.end()
        return
      }
      const segments = segmentsAfter(pathname, API + '/runtime')
      if (segments === undefined || segments.length !== 1) {
        response.writeHead(404)
        response.end()
        return
      }
      // An exact-name allow-list: a segment carrying a separator never matches.
      const runtimeName = segments[0]
      let base
      if (runtimeName === 'live2dcubismcore.min.js') base = coreBase
      else if (runtimeName === 'live2d-vendor.js') base = vendorBase
      else {
        response.writeHead(404)
        response.end()
        return
      }
      const file = join(base, runtimeName)
      if (!existsSync(file)) {
        // Cubism Core 走官方 CDN 兜底：用户不用再自己找文件。
        if (runtimeName === 'live2dcubismcore.min.js') {
          void fetchCoreFromCdn(response, file)
          return
        }
        sendJson(response, 404, { ok: false, error: 'runtime-file-missing', file: runtimeName })
        return
      }
      serveFile(request, response, base, file, CAP_RUNTIME)
    },
  }
}


// ---------------------------------------------------------------- activity
//
// Session-activity mirror (requirement #4): the pet follows the DSH agent's
// real lifecycle instead of only reacting to clicks.
//
// The event vocabulary is the official one (verified against dsh-agent's
// runtime-types): 'agent/status' carries idle <-> running, 'agent/turn-stopping'
// fires when a turn finishes, 'agent/error' on failure, and 'approval/request'
// (a waterfall event, so it must be resumed) while the user is being asked.
//
// Delivery is a same-origin SSE stream rather than polling: transitions are
// pushed the moment they happen, and an idle page costs only a keep-alive
// comment frame.

/** The activity phases the browser half understands. */
export const ACTIVITY_PHASES = [
  'idle', 'thinking', 'waiting', 'asking', 'tool', 'helper', 'queued', 'done', 'failed',
]

/** How long the 'done' celebration is held before falling back to idle. */
const DONE_HOLD_MS = 3500

/** "你的消息排队了"给一个短促的收到反应，然后回到原来在演的东西。 */
const QUEUED_HOLD_MS = 1600

/** SSE keep-alive interval. */
const SSE_PING_MS = 30000

/**
 * The activity hub: folds DSH session events into one coarse phase, and fans
 * that phase out to every subscribed SSE response.
 */
export class ActivityHub {
  constructor() {
    this.phase = 'idle'
    this.detail = ''
    this.listeners = new Set()
    this.holdTimer = undefined
    this.eventSeq = 0
  }

  /** Current snapshot (sent as the first frame of every stream). */
  snapshot() {
    return { phase: this.phase, detail: this.detail, at: Date.now() }
  }

  /** Subscribe one SSE response; returns the unsubscribe function. */
  subscribe(listener) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  set(phase, detail = '') {
    if (this.phase === phase && this.detail === detail) return
    this.phase = phase
    this.detail = detail
    this.emit()
  }

  /**
   * 演一个**短促反应**相位，过一会儿自动回落到 `fallback`。
   *
   * `done`（庆祝）和 `queued`（收到你排队的消息）都是这一类：宠物演一下，然后回到
   * 它该在的地方。回落之前会确认相位没被别人接管 —— 这段时间里工具开始了、或者
   * 新一轮说话了，就不要再把它拽回旧的 fallback。
   */
  hold(phase, ms, fallback = 'idle') {
    if (this.holdTimer !== undefined) clearTimeout(this.holdTimer)
    this.set(phase, '')
    this.holdTimer = setTimeout(() => {
      this.holdTimer = undefined
      if (this.phase === phase) this.set(fallback, '')
    }, ms)
    // Keep the process free to exit; the timer is purely cosmetic.
    this.holdTimer?.unref?.()
  }

  /**
   * Enter the 'done' celebration and fall back to idle after a hold, so the
   * pet visibly finishes a turn instead of snapping straight back.
   */
  celebrate() {
    this.hold('done', DONE_HOLD_MS, 'idle')
  }

  emit() {
    const payload = this.snapshot()
    for (const listener of this.listeners) {
      try {
        listener(payload)
      } catch {
        /* a dead stream must not break the others */
      }
    }
  }

  /**
   * 发一条独立的“提醒事件”。它不参与全局 phase 去重，因此同一个 phase 的
   * 第二个会话事件也会被推给浏览器；浏览器按 key 去重并播放提示音。
   */
  notify(phase, detail = '', sessionId = '', key) {
    const eventKey = key ?? `${phase}:${sessionId}:${Date.now()}:${++this.eventSeq}`
    const payload = {
      type: 'sound',
      phase,
      detail,
      sessionId,
      key: eventKey,
      at: Date.now(),
    }
    for (const listener of this.listeners) {
      try {
        listener(payload)
      } catch {
        /* a dead stream must not break the others */
      }
    }
  }

  dispose() {
    if (this.holdTimer !== undefined) {
      clearTimeout(this.holdTimer)
      this.holdTimer = undefined
    }
    this.listeners.clear()
  }
}

/**
 * How long the pet stays in the 'tool' phase after the last tool returns.
 *
 * Long enough to bridge the gap between consecutive tool calls in one turn
 * (otherwise the phase flaps and the animation restarts constantly), short
 * enough that the pet visibly settles once the work really stops.
 */
const TOOL_IDLE_MS = 1200

/**
 * Fold the official DSH events into hub phases. Every subscription is optional
 * at runtime: an older host that lacks one simply keeps mirroring the others.
 */
export function attachActivityEvents(ctx, hub, getScope) {
  const on = (event, handler) => {
    try {
      ctx.on(event, handler)
    } catch {
      /* host without this event */
    }
  }
  // Waterfall events only continue if the handler resumes the chain, so a
  // throw here would silently break tool execution for the whole session.
  const onWaterfall = (event, handler) => {
    try {
      ctx.on(event, (...args) => {
        try {
          return handler(...args)
        } catch {
          // Never swallow the chain: hand control straight on.
          const next = args[args.length - 1]
          return typeof next === 'function' ? next() : undefined
        }
      })
    } catch {
      /* host without this event */
    }
  }
  // 这里只订阅事件、不取 `agents` / `sessions` 服务：事件载荷里已经带着 agent
  // 对象（`agent/status`、`agent/error`、`tools/*` 都是），把服务写进 `inject`
  // 只会让整只插件在缺服务的宿主上**不加载**，换不到任何东西。
  // ---------------------------------------------------------------------
  // 会话进度折叠：失败/中断判定 · 完成抑制 · 子会话聚合
  //
  // 判据对照宿主 `turn/end` 的 data.reason 契约（与 dsh-purge / 通知插件同源）：
  //   reason.kind ∈ { completed, blocked, aborted, error, interrupted, max-tokens }
  //   aborted 且 reason.reason 为 user/cancel ⇒ 用户主动中止（不报错、也不庆祝）。
  //
  // 注意：`agent/turn-stopping` 触发时本轮的 `turn/end` 还没落盘，拿不到 reason；
  // 所以在 `agent/status=idle`（turn 已结束、turn/end 已写入）之后再读
  // `session.snapshotEvents()`，这是唯一稳妥的时机。
  // ---------------------------------------------------------------------
  let activeSubagents = 0       // 正在跑的子代理数（子会话聚合：等它们全完再庆祝）
  const runningSubagents = new Set()
  const pendingCelebrateSessions = new Set() // 主回合已结束、但被子代理挡住的待庆祝（按会话）
  const celebrateTimers = new Map()          // 每个会话独立的完成防抖计时器
  // 这两个状态必须**按会话**记：多会话同时跑时，A 会话的 running 不能代表 B 会话跑过，
  // A 会话的 error 也不能让 B 会话在缺 reason 时被误判失败。
  const ranSessions = new Set()     // 上电后真的跑过一轮的会话（加载即空闲不庆祝）
  const erredSessions = new Set()   // 本轮出现过 agent/error（仅当 turn/end 缺 reason 时兜底判失败）
  /** 会话键：优先 agent id，拿不到时退回 session id（最后才用 'main'）。 */
  const sessionKeyOf = (agent) => agent?.id ?? agent?.session?.id ?? 'main'

  /**
   * 取消某会话挂起的「完成」庆祝（新一轮 / 新活动 / 排队输入都会取消）。
   *
   * `undefined` 表示**不知道是哪个会话**：这时什么都不做，而不是清空全局 ——
   * 以前那种写法在 `tools/pre-execute` 拿不到 `exec.agent`（PTC / 嵌套调用）时
   * 会把别的会话刚排好的庆祝一起清掉。
   */
  const cancelCelebration = (agentId) => {
    if (agentId === undefined) return
    const timer = celebrateTimers.get(agentId)
    if (timer !== undefined) clearTimeout(timer)
    celebrateTimers.delete(agentId)
    pendingCelebrateSessions.delete(agentId)
  }

  /** 读本会话最近一条 `turn/end` 的 reason；拿不到返回 undefined（旧宿主降级）。 */
  const lastTurnReason = (agent) => {
    try {
      const session = agent?.session
      const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : undefined
      if (!Array.isArray(events)) return undefined
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i]
        if (event?.type === 'turn/end') return event.data?.reason
      }
      return undefined
    } catch {
      return undefined
    }
  }
  const isUserAbort = (reason) => {
    if (!reason || reason.kind !== 'aborted') return false
    const cause = reason.reason
    if (cause === 'user' || cause === 'cancel') return true
    return Boolean(cause && typeof cause === 'object' && (cause.kind === 'user' || cause.kind === 'cancel'))
  }
  const isAbnormalReason = (reason) => Boolean(reason
    && ['error', 'aborted', 'interrupted', 'max-tokens'].includes(reason.kind))
  const inboxBusy = (agent) => {
    try {
      const inbox = agent?.inbox
      if (!inbox) return false
      if (typeof inbox.hasPending === 'function') return Boolean(inbox.hasPending())
      if (typeof inbox.size === 'number') return inbox.size > 0
      if (typeof inbox.length === 'number') return inbox.length > 0
    } catch {
      /* ignore */
    }
    return false
  }
  /**
   * 完成庆祝：延迟一小段再演。期间若又开了新一轮（自动续跑 / 排队输入 / goal 续跑），
   * `agent/status=running` 会把它取消 —— 这就是「自动续跑不重复庆祝」。
   * 有子代理在跑则先挂起，等最后一个 `subagent/end` 再庆祝（子会话聚合）。
   */
  const DONE_DEBOUNCE_MS = 450
  // 提醒范围 = 'main' 时不等子会话（主会话一结束就庆祝）；其余范围沿用子会话聚合。
  const scopeIsMainOnly = () => {
    try { return typeof getScope === 'function' && getScope() === 'main' } catch { return false }
  }
  const scheduleCelebration = (agent) => {
    const agentId = sessionKeyOf(agent)
    if (!scopeIsMainOnly() && activeSubagents > 0) { pendingCelebrateSessions.add(agentId); return }
    if (inboxBusy(agent)) return // 还有排队输入：这一轮不是真正的结束
    const previous = celebrateTimers.get(agentId)
    if (previous !== undefined) clearTimeout(previous)
    const timer = setTimeout(() => {
      celebrateTimers.delete(agentId)
      if (!scopeIsMainOnly() && activeSubagents > 0) { pendingCelebrateSessions.add(agentId); return }
      hub.celebrate()
      hub.notify('done', '', agentId)
    }, DONE_DEBOUNCE_MS)
    celebrateTimers.set(agentId, timer)
    timer?.unref?.()
  }

  on('agent/status', (payload) => {
    const status = payload?.status
    const agent = payload?.agent
    // 子代理的 status 也是全局事件；主会话的「完成/失败」判定不能拿它当自己结束。
    if (agent?.session?.header?.origin === 'subagent') {
      if (status === 'running') {
        runningSubagents.add(agent.id)
        activeSubagents = runningSubagents.size
        if (hub.phase !== 'waiting' && hub.phase !== 'asking') {
          hub.set('helper', agent.session.header.title ?? agent.id ?? '')
        }
        hub.notify('helper', '', agent.id)
      } else if (status === 'idle') {
        runningSubagents.delete(agent.id)
        activeSubagents = runningSubagents.size
        if (activeSubagents > 0) return
        const waiting = [...pendingCelebrateSessions]
        pendingCelebrateSessions.clear()
        if (waiting.length > 0) {
          hub.celebrate()
          for (const id of waiting) hub.notify('done', '', id)
        } else if (hub.phase === 'helper') {
          hub.set('thinking', '')
        }
      }
      return
    }
    if (status === 'running') {
      const key = sessionKeyOf(agent)
      ranSessions.add(key)
      erredSessions.delete(key)
      cancelCelebration(key) // 新一轮开始：只取消这个会话的待庆祝
      hub.set('thinking', '')
      hub.notify('thinking', '', key)
      return
    }
    if (status !== 'idle') return
    const key = sessionKeyOf(agent)
    if (!ranSessions.delete(key)) { // 插件加载时就空闲的会话：不庆祝
      if (hub.phase !== 'done') hub.set('idle', '')
      return
    }
    const reason = lastTurnReason(agent)
    const wasError = erredSessions.delete(key)
    if (isAbnormalReason(reason)) {
      if (isUserAbort(reason)) {
        hub.set('idle', '')  // 用户主动中止：安静归位
      } else {
        hub.set('failed', '')                    // 出错 / 中断 / 超长：判失败，不庆祝
        hub.notify('failed', '', key)
      }
      return
    }
    if (reason === undefined && wasError) {         // 旧宿主无 reason，但本轮见过 agent/error
      hub.set('failed', '')
      hub.notify('failed', '', key)
      return
    }
    // completed / blocked / 未知：按完成处理（延迟 + 可取消）
    if (hub.phase !== 'done') hub.set('idle', '')
    scheduleCelebration(agent)
  })
  // 只记错误信号，不立刻切 failed —— 让「被重试挽回」的轮次能安静走到完成，不误报。
  on('agent/error', (payload) => { erredSessions.add(sessionKeyOf(payload?.agent)) })
  // approval/request is a waterfall event: it MUST resume the chain.
  on('approval/request', (_request, next) => {
    hub.set('waiting', '')
    return typeof next === 'function' ? next() : undefined
  })

  // Tool activity refines the generic 'thinking' phase while a turn runs.
  //
  // The obvious-looking event name for this is 'tool/call', but that is a
  // SESSION LOG event (a record appended to the transcript), not a cordis
  // lifecycle event — subscribing to it never fires, which is why the pet
  // appeared to ignore tool activity entirely. The live hooks are the
  // 'tools/*' waterfall events, which carry the ToolExecution itself.
  //
  // A turn usually runs MANY tools back to back, so reverting the instant one
  // returns would flap tool -> thinking -> tool several times a second, and each
  // transition restarts the pet's animation. The revert is therefore debounced:
  // it only happens once the tools actually stop arriving.
  let toolIdleTimer
  onWaterfall('tools/pre-execute', (exec, next) => {
    if (toolIdleTimer !== undefined) {
      clearTimeout(toolIdleTimer)
      toolIdleTimer = undefined
    }
    const toolAgentId = exec?.agent?.id ?? exec?.session?.id
    cancelCelebration(toolAgentId) // 又有工具开跑：只取消这个会话的待庆祝
    const name = exec?.name
    hub.set('tool', typeof name === 'string' ? name : '')
    hub.notify('tool', typeof name === 'string' ? name : '', toolAgentId)
    return next()
  })
  onWaterfall('tools/post-execute', (_exec, _result, next) => {
    if (toolIdleTimer !== undefined) clearTimeout(toolIdleTimer)
    toolIdleTimer = setTimeout(() => {
      toolIdleTimer = undefined
      // Only step down if nothing else has taken over in the meantime.
      if (hub.phase === 'tool') hub.set('thinking', '')
    }, TOOL_IDLE_MS)
    return next()
  })

  // ---- DSH 0.1.7 里另外三个值得接的状态 --------------------------------------
  //
  // 事件词汇表在 0.1.7 里已经不小（`*.d.ts` 里声明了 100 个可订阅事件），但只有一部分
  // 能翻译成"宠物该演什么"。挑的标准是**它填的是不是一个真实的空档**：
  //
  //   asking  ← user-questions/request：以前"在等你回答问题"这段时间宠物还在演"干活"，
  //             看着像它没停过 ✗ —— 这是最大的一个空档；
  //   helper  ← subagent/start|end：子代理是**长活**（几分钟），和一次普通工具调用
  //             混在一起看不出区别；
  //   queued  ← agent/inbox/inserted：你发的话在它忙的时候插进来，现在至少给个"收到"。
  //
  // 没接的（评估过，不值得）：`fs/write-intent` / `edit-intent` —— 宠物在 tool 相位已经
  // 演「写本本」了，再拆一个 editing 和它重复；`workflow/*` —— 工作流本身是工具调用，
  // 已被 tool 覆盖（`workflow/phase` 的标题倒是可以当 detail，但宠物目前不显示 detail）；
  // `agent/status` 只有 idle / running 两个值，给不出更细的东西。

  // `user-questions/request` 是 waterfall：链一直挂到**你把问题答完**才 resume，所以
  // 这个相位正好等于"卡在等你"的那段，不用自己计时。
  onWaterfall('user-questions/request', (_request, next) => {
    hub.set('asking', '')
    const answered = typeof next === 'function' ? next() : undefined
    const back = () => {
      if (hub.phase === 'asking') hub.set('thinking', '')
    }
    if (answered !== null && typeof answered?.then === 'function') {
      answered.then(back, back)
      return answered
    }
    back()
    return answered
  })
  on('subagent/start', (info) => {
    const id = info?.id ?? info?.sessionId
    if (id !== undefined) runningSubagents.add(id)
    activeSubagents = runningSubagents.size
    const label = typeof info?.name === 'string'
      ? info.name
      : (typeof info?.label === 'string' ? info.label : '')
    if (hub.phase !== 'waiting' && hub.phase !== 'asking') hub.set('helper', label)
  })
  on('subagent/end', (info) => {
    const id = info?.id ?? info?.sessionId
    if (id !== undefined) runningSubagents.delete(id)
    activeSubagents = runningSubagents.size
    if (activeSubagents > 0) return
    if (pendingCelebrateSessions.size > 0) {
      // 主回合早已结束，一直在等这些子代理收尾 —— 现在才真正完成
      const waiting = [...pendingCelebrateSessions]
      pendingCelebrateSessions.clear()
      hub.celebrate()
      for (const waitingId of waiting) hub.notify('done', '', waitingId)
    } else if (hub.phase === 'helper') {
      hub.set('thinking', '')
    }
  })
  on('agent/inbox/inserted', (payload) => {
    const agentId = payload?.agent?.id ?? payload?.agent?.session?.id
    cancelCelebration(agentId) // 有排队输入 = 这个会话还没真正结束，撤销待庆祝
    // 回到"刚才在演的那个"（可能是 tool / asking，也可能是 idle）——不要一律回 idle，
    // 那会让一个正在跑工具的回合看起来停了。
    const previous = hub.phase
    hub.hold('queued', QUEUED_HOLD_MS, previous === 'queued' ? 'thinking' : previous)
    hub.notify('queued', '', agentId)
  })

  // 审批 / 提问是 agent-scoped 的 waterfall 事件；宿主插件挂在根作用域时不一定收到
  // （实测 DSH 0.2.2：`ask_user_question` 只发 tool 相位，asking 完全没出现）。
  // TypertGateway 的 `getPendingRemoteEvents()` 是宿主侧权威的"正在等用户"清单，
  // 会话控制器判断 pendingInput 用的也是它。这里低频轮询，把它折成 waiting/asking。
  //
  // **先做能力探测再接管**：这个方法 0.2.2 才有（0.2.1-rc.2 的 gateway 上没有）。
  // 老宿主上它拿不到、清单恒为空，若照旧执行 `else hub.set('thinking')`，
  // 就会把 `approval/request` 刚设好的 waiting 每 250 ms 踩回去一次 —— 用户看到的是
  // "审批时宠物闪一下就回去干活"。所以方法不存在时整段不介入，交回上面的事件订阅。
  const seenPendingKeys = new Set()
  const pendingTimer = setInterval(() => {
    let gateway
    try {
      gateway = typeof ctx.get === 'function' ? ctx.get('typertGateway') : undefined
    } catch {
      gateway = undefined
    }
    if (typeof gateway?.getPendingRemoteEvents !== 'function') return
    try {
      const rows = gateway.getPendingRemoteEvents() ?? []
      let phase = ''
      const nextPending = new Set()
      for (const row of rows) {
        if (row?.event !== 'approval/request' && row?.event !== 'user-questions/request') continue
        const kind = row.event === 'approval/request' ? 'waiting' : 'asking'
        phase = kind === 'waiting' ? 'waiting' : (phase === '' ? 'asking' : phase)
        const agentId = row.agentId === undefined ? '' : String(row.agentId)
        const key = `pending:${row.event}:${agentId}`
        nextPending.add(key)
        if (!seenPendingKeys.has(key)) {
          seenPendingKeys.add(key)
          hub.notify(kind, '', agentId)
        }
      }
      for (const key of [...seenPendingKeys]) if (!nextPending.has(key)) seenPendingKeys.delete(key)
      if (phase !== '') {
        if (hub.phase !== phase) hub.set(phase, '')
      } else if (hub.phase === 'waiting' || hub.phase === 'asking') {
        hub.set('thinking', '')
      }
    } catch {
      /* 读不到清单：保持当前相位，别乱动 */
    }
  }, 250)
  pendingTimer?.unref?.()
  try {
    ctx.effect(() => () => clearInterval(pendingTimer), 'live2d-pet: pending interaction poll')
  } catch {
    /* 没有 effect 的测试上下文 */
  }
}

/** The activity stream + snapshot route. */
function eventsRoute(hub) {  return {
    kind: 'exact',
    path: API + '/events',
    handler: (request, response) => {
      if (!loopbackOnly(request)) {
        response.writeHead(403)
        response.end()
        return
      }
      if (request.method !== 'GET' || hub === undefined) {
        response.writeHead(405, { allow: 'GET' })
        response.end()
        return
      }
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      const frame = (payload) => {
        // Guard every write: the peer may have gone away mid-push.
        try {
          response.write('data: ' + JSON.stringify(payload) + '\n\n')
        } catch {
          /* stream already closed */
        }
      }
      frame(hub.snapshot())
      const unsubscribe = hub.subscribe(frame)
      const ping = setInterval(() => {
        try {
          response.write(': ping\n\n')
        } catch {
          /* stream already closed */
        }
      }, SSE_PING_MS)
      ping.unref?.()
      const close = () => {
        clearInterval(ping)
        unsubscribe()
      }
      request.on('close', close)
      response.on('close', close)
      response.on('error', close)
    },
  }
}

/**
 * 显示层路由：桌宠在页面内还是桌面上。
 *
 * `GET` 给浏览器（它每秒问一次"现在该谁管这只宠物"），`POST` 给设置页（改偏好）。
 * **页面只读、不写** —— 判定与"拉起/收掉桌面端"都在宿主半区，两个写者会互相擦。
 */
function layerRoute(display) {
  return {
    kind: 'exact',
    path: API + '/layer',
    handler: async (request, response) => {
      if (!loopbackOnly(request)) {
        response.writeHead(403)
        response.end()
        return
      }
      if (request.method === 'POST') {
        let body = ''
        try {
          for await (const chunk of request) body += chunk
          const parsed = JSON.parse(body === '' ? '{}' : body)
          // `{action:"download-desktop"}`：把平台子包拉下来。**先回话、后台下** ——
          // 让这个请求等 5MB 下完的话，页面每秒的轮询会被堵住，观感是"卡住了"。
          if (parsed.action === 'download-desktop') {
            const started = display.startDownload()
            sendJson(response, 200, { ok: true, download: started, ...display.reconcile(), binary: display.binaryInfo() })
            return
          }
          display.setMode(parsed.mode)
        } catch {
          sendJson(response, 400, { ok: false, error: 'bad-body' })
          return
        }
      } else if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { allow: 'GET, HEAD, POST' })
        response.end()
        return
      }
      // 页面自己报来的地址就是 DSH 的地址（端口是配置的，猜会猜错）。
      //
      // ⚠️ 但**官方桌面客户端的页面 origin 是 `dsh-app://app`**（自定义协议）—— 那个值
      // 进不了 `setDshUrl`（它只收 `http(s)://`），于是会一直退回 3080 兜底：
      // 壳以挂载模式连上一个没人听的端口 ⇒ 桌面上什么都没有（用户 2026-09-30 报的
      // "插件里点桌面打开的 exe 显示不出宠物，直接双击倒是能出"就是这个）。
      // 所以**同时看 `Host` 头** —— 自定义协议下应用会把请求转给本地服务，Host 才是真的。
      const origin = request.headers?.origin
      if (typeof origin === 'string') display.setDshUrl(origin)
      const host = request.headers?.host
      if (typeof host === 'string' && /^[\w.\-]+(:\d+)?$/.test(host)) {
        display.setDshUrl('http://' + host)
      }
      // 每次读状态都顺手 reconcile 一次：设置页点完马上能看到结果，不用等下一个 tick。
      const status = display.reconcile()
      sendJson(response, 200, {
        ok: true,
        ...status,
        // 下载进度：设置页靠每秒的轮询把它显示出来。
        download: display.downloadState(),
        // 二进制在不在 —— 设置页那一行要如实告诉用户"下一句该干什么"。
        binary: display.binaryInfo(),
      })
    },
  }
}

/**
 * 共享设置路由（`GET|POST /api/live2d-pet/settings`）。
 *
 * 为什么需要它：桌面端页面与 DSH 页面**不是同一个 origin**（壳有自己的随机端口），
 * localStorage 按 origin 隔离 ⇒ 两边各存一份、永不互见（用户报的"桌面的设置与 DSH 里的
 * 设置没有同步"）。所以设置要放到两端都能读的地方：`%DSH_HOME%\pet-settings.json`。
 *
 * 只同步三类**共享**项（tuning / overrides / outfit）；窗口自己的位置与大小不在这里。
 */
function settingsRoute(home) {
  return {
    kind: 'exact',
    path: API + '/settings',
    handler: async (request, response) => {
      if (!loopbackOnly(request)) {
        response.writeHead(403)
        response.end()
        return
      }
      if (request.method === 'POST') {
        let body = ''
        try {
          for await (const chunk of request) body += chunk
          const parsed = JSON.parse(body === '' ? '{}' : body)
          const written = writeSettings(home, parsed)
          if (written === null) {
            sendJson(response, 500, { ok: false, error: 'write-failed' })
            return
          }
          sendJson(response, 200, { ok: true, ...written })
          return
        } catch {
          sendJson(response, 400, { ok: false, error: 'bad-body' })
          return
        }
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { allow: 'GET, HEAD, POST' })
        response.end()
        return
      }
      sendJson(response, 200, { ok: true, ...readSettings(home) })
    },
  }
}

// 回环地址仍可能被 DNS 重绑定命中：写入接口只认服务器实际监听端口的本机 Host。
function trustedSoundHost(request) {
  const port = request.socket?.localPort
  const host = request.headers.host?.toLowerCase()
  return Number.isInteger(port) && [
    `127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`,
  ].includes(host)
}

/**
 * 读一条 JSON 请求体（带上限）。返回 `{ parsed }` 或 `{ error }`。
 *
 * 单独抽出来是因为"声音库"与"相位上传"两条路由都要用；上限由调用方给
 * （`MAX_SOUND_BODY` 已经给 base64 留过膨胀余量）。
 */
async function readJsonBody(request, limit) {
  let size = 0
  const chunks = []
  try {
    for await (const chunk of request) {
      size += chunk.length
      if (size > limit) return { error: 'too-large' }
      chunks.push(chunk)
    }
  } catch {
    return { error: 'bad-body' }
  }
  try {
    return { parsed: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  } catch {
    return { error: 'bad-body' }
  }
}

/**
 * 会写本地文件的请求必须同时满足：可信 Host、同源（若有 Origin）、声明 JSON。
 * `needJson = false` 给 DELETE 用（它没有请求体）。
 */
function mutationGuard(request, needJson = true) {
  if (!trustedSoundHost(request)) return 'untrusted-host'
  const origin = request.headers.origin
  if (typeof origin === 'string' && origin !== `http://${request.headers.host}` && origin !== `https://${request.headers.host}`) return 'cross-origin'
  if (needJson && !/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) return 'json-required'
  return undefined
}

// 音频接口的 pet id 必须来自当前目录；音频文件本身永不进入宠物目录。
function soundRoute(home) {
  return {
    kind: 'prefix',
    path: API + '/sound',
    handler: async (request, response) => {
      const fail = (status, error) => sendJson(response, status, { ok: false, error })
      if (!loopbackOnly(request)) return fail(403, 'forbidden')
      let parts
      try {
        parts = segmentsAfter(new URL(request.url ?? '/', 'http://pet.local').pathname, API + '/sound')?.map(decodeURIComponent)
      } catch { return fail(400, 'invalid-path') }
      if (!parts || (parts.length !== 1 && parts.length !== 2)
        || !/^[A-Za-z0-9_-]+$/.test(parts[0])
        || (parts.length === 2 && !SOUND_PHASES.includes(parts[1]))) return fail(404, 'not-found')
      const [id, phase] = parts
      if (!buildCatalog().some((pet) => pet.id === id)) return fail(404, 'not-found')
      if (request.method === 'POST') {
        if (phase === undefined) return fail(405, 'method-not-allowed')
        if (!trustedSoundHost(request)) return fail(403, 'untrusted-host')
        // 浏览器的跨站请求不能更改本地文件；代理端用自己的 Host 转发。
        const origin = request.headers.origin
        if (typeof origin === 'string' && origin !== `http://${request.headers.host}` && origin !== `https://${request.headers.host}`) return fail(403, 'cross-origin')
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) return fail(415, 'json-required')
        let size = 0
        const chunks = []
        try {
          for await (const chunk of request) {
            size += chunk.length
            if (size > MAX_SOUND_BODY) return fail(413, 'body-too-large')
            chunks.push(chunk)
          }
        } catch { return fail(400, 'bad-body') }
        let parsed
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return fail(400, 'bad-body') }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail(400, 'bad-body')
        try {
          if (parsed.action === 'reset' && Object.keys(parsed).length === 1) resetSound(home, id, phase)
          else if (Object.keys(parsed).length === 1 && Object.hasOwn(parsed, 'base64')) {
            const bytes = decodeSound(parsed.base64)
            if (!bytes) return fail(400, 'invalid-audio')
            writeSound(home, id, phase, bytes)
          } else return fail(400, 'bad-body')
        } catch { return fail(500, 'write-failed') }
        return sendJson(response, 200, { ok: true })
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') return fail(405, 'method-not-allowed')
      if (phase === undefined) {
        const sounds = {}
        for (const key of SOUND_PHASES) {
          const sound = readSound(home, id, key)
          if (sound) sounds[key] = {
            url: `${API}/sound/${encodeURIComponent(id)}/${key}?token=${sound.token}`,
            mime: sound.mime, bytes: sound.bytes.length, token: sound.token,
          }
        }
        return sendJson(response, 200, { ok: true, sounds })
      }
      const sound = readSound(home, id, phase)
      if (!sound) return fail(404, 'not-found')
      response.writeHead(200, {
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'content-type': sound.mime, 'content-length': String(sound.bytes.length),
      })
      response.end(request.method === 'HEAD' ? undefined : sound.bytes)
    },
  }
}

/** The complete route table this plugin owns. */
export function buildRoutes(hub, display, home) {
  const routes = [catalogRoute(), assetRoute(), runtimeRoute(), eventsRoute(hub)]
  if (display !== undefined) routes.push(layerRoute(display))
  // 共享设置：不依赖显示层（测试里也可能只给 home）。
  if (typeof home === 'string' && home !== '') {
    routes.push(settingsRoute(home), soundRoute(home), soundsRoute(home), soundFileRoute(home))
  }
  // DSH 0.3.0-rc.4 的 WebServer 路由默认要求认证（`auth: 'required'`）。桌面壳用
  // `--attach` 直连本机回环 API，它拿不到 Electron 主进程专用的 dsh-desktop-session
  // 凭据，也拿不到浏览器 Token 的 Cookie；不显式声明匿名就会 401（页面在、宠物空）。
  // 这些路由只服务本机桌宠，每个 handler 另有 loopbackOnly() 守门；声明 anonymous 后
  // DSH Connection 的 Host / Origin / Sec-Fetch-Site 来源检查仍然生效，跨站页面被拒。
  return routes.map((route) => ({ auth: 'anonymous', ...route }))
}

export function apply(ctx) {
  const hub = new ActivityHub()
  attachActivityEvents(ctx, hub, () => {
    try { return readSettings(dshHome()).overrides?.notify?.scope ?? 'wait' } catch { return 'wait' }
  })
  ctx.effect(() => () => hub.dispose(), 'live2d-pet: activity hub')

  // 显示层：每秒一次"按偏好把两边摆正"。桌面端的二进制由平台子包带下来
  // （`lib/desktop.js`），没有就只是提示，不影响页面内那只。
  const display = createDisplayLayer({
    home: dshHome(),
    hint: desktopHint({ home: dshHome() }),
    resolveBinary: () => resolveDesktopBinary({ home: dshHome() }),
    log: (message) => console.log('[live2d-pet] ' + message),
  })
  // 宿主侧把它挂出来：设置路由与 `/api/live2d-pet/layer` 共用同一个控制器。
  display.binaryInfo = () => {
    const found = resolveDesktopBinary({ home: dshHome() })
    return {
      found: found !== undefined,
      path: found?.path ?? null,
      source: found?.source ?? null,
      supported: desktopSupported(),
      hint: desktopHint({ home: dshHome() }),
    }
  }
  const tick = setInterval(() => {
    try {
      display.reconcile()
    } catch (error) {
      console.log('[live2d-pet] 显示层 reconcile 失败：' + String(error && error.message))
    }
  }, 1000)
  tick.unref?.()
  ctx.effect(() => () => {
    clearInterval(tick)
    display.dispose()
  }, 'live2d-pet: display layer')

  ctx.inject(['webServer'], (host) => {
    for (const route of buildRoutes(hub, display, dshHome())) {
      try {
        host.effect(() => host.webServer.register(route), 'live2d-pet: route ' + route.path)
      } catch (error) {
        host.logger?.warn('live2d-pet: route ' + route.path + ' failed: ' + String(error))
      }
    }
  })
}
