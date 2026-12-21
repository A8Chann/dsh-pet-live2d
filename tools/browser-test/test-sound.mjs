// 提示音单元测试（3.7.0 声音库之后）：在真实客户端代码上替换浏览器音频设备，
// 断言「默认静音、开启后响、单相位无声、指定声音、音量、旧存档兜底」这些契约。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { join } from 'node:path'
import { PLUGIN } from './paths.mjs'

const audios = []
const sources = []
const gains = []
const frequencies = []
const ramps = []

class FakeAudio {
  constructor(url) {
    this.url = url
    this.volume = 1
    this.plays = 0
    this.pauses = 0
    audios.push(this)
  }
  play() { this.plays++; return Promise.resolve() }
  pause() { this.pauses++ }
  addEventListener() {}
}
class FakeAudioBuffer {
  duration = 0.5
}
class FakeAudioContext {
  state = 'running'
  currentTime = 1
  destination = {}
  decodeAudioData() { return Promise.resolve(new FakeAudioBuffer()) }
  createBufferSource() {
    const source = {
      buffer: null,
      connect() {},
      start() { sources.push({ buffer: source.buffer }) },
      stop() {},
    }
    return source
  }
  createGain() {
    const gain = {
      gain: {
        value: 1,
        setValueAtTime() {},
        linearRampToValueAtTime: (value) => ramps.push(value),
        exponentialRampToValueAtTime() {},
      },
      connect() {},
    }
    gains.push(gain)
    return gain
  }
  createOscillator() {
    const oscillator = {
      type: '',
      frequency: { value: 0 },
      connect() {},
      start: () => frequencies.push(oscillator.frequency.value),
      stop() {},
    }
    return oscillator
  }
  suspend() { this.state = 'suspended'; return Promise.resolve() }
  resume() { this.state = 'running'; return Promise.resolve() }
}

const store = new Map()
const document = { visibilityState: 'hidden', hasFocus: () => false }
const window = {
  __petLocale: 'zh',
  AudioContext: FakeAudioContext,
  Audio: FakeAudio,
  location: { protocol: 'http:', host: 'localhost', origin: 'http://localhost' },
  localStorage: {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
    removeItem: (key) => store.delete(key),
  },
  addEventListener() {},
  removeEventListener() {},
  // 音量滑杆的试听是防抖的，所以这里得有真的定时器才能验「停手才响一次」。
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  atob: (text) => Buffer.from(text, 'base64').toString('latin1'),
  __ModuleLoader__: { load: ({ factory }) => { window.plugin = factory(() => ({ createElement() {} })) } },
}

const source = readFileSync(join(PLUGIN, 'lib', 'client.js'), 'utf8')
const seam = '  exports.apply = apply;'
assert.equal(source.split(seam).length, 2, '客户端测试入口只能有一处')
const exportSeam = `  exports.testSound = {
    flags: FLAGS, tune: TUNING, overrides: PHASE_OVERRIDES, manifest: MANIFEST,
    applyFlag, applyTuning, restoreTuning, restoreOverrides,
    soundNotesFor, previewNotesFor, canPreviewPhaseSound, previewPhaseSound,
    previewVolumeSound, playPhaseSoundNow, setPhaseBubble,
  };\n${seam}`
runInNewContext(source.replace(seam, exportSeam), {
  window, document, console, Map, Set, fetch: () => Promise.resolve({ status: 404 }),
  Audio: FakeAudio, AudioBuffer: FakeAudioBuffer,
  setTimeout, clearTimeout,
})
const sound = window.plugin.testSound
const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

// 当前宠物的最小清单：默认 done = 两音（老一套宠物音符），没有额外的声音库绑定。
sound.manifest.current = {
  id: 'pet-a',
  sounds: { done: [[440, 0]], failed: [[300, 0]] },
  bubbles: { phase: { done: { text: '完成' } } },
  soundLibrary: [],
}

// ---- 1. 宠物音符优先级 + 旧宠物兜底 + 老「空数组 = 静音」存档 ----------------
const plain = (value) => JSON.parse(JSON.stringify(value))
assert.deepEqual(plain(sound.soundNotesFor('done')), [[440, 0]], '宠物声明的音符优先于内置表')
sound.manifest.current.sounds = null
assert.deepEqual(plain(sound.soundNotesFor('done')), [[660, 0], [880, 0.13]],
  '没有 sounds 字段的老宠物回落到内置四声')
sound.manifest.current.sounds = { done: [[440, 0]], failed: [[300, 0]] }
sound.restoreOverrides({ sounds: { done: [] } })
assert.deepEqual(plain(sound.soundNotesFor('done')), [], '老存档的空数组仍然是单相位静音')
sound.restoreOverrides({ sounds: {} })
assert.deepEqual(plain(sound.soundNotesFor('done')), [[440, 0]], '清掉覆盖后回到宠物音符')

// ---- 2. 默认静音 / 页面在看着时不提醒 / 开启后按真实音量响 --------------------
sound.applyFlag('soundEnabled', false)
sound.restoreTuning({ soundVolume: 0.35 })
sound.playPhaseSoundNow('done')
await flush()
assert.equal(sources.length, 0, '总开关默认关闭：开启前不出声')

sound.applyFlag('soundEnabled', true)
document.visibilityState = 'visible'
sound.playPhaseSoundNow('done')
await flush()
assert.equal(sources.length, 0, '默认提醒时机「仅后台或最小化」：用户正看着页面时不响')

document.visibilityState = 'hidden'
sound.playPhaseSoundNow('done')
await flush()
assert.equal(sources.length, 1, '切到后台后开启提示音：真实相位会出声')
assert.equal(gains.at(-1)?.gain.value, 0.35, '默认内置 WAV 走 Web Audio，音量取 soundVolume')

sound.restoreTuning({ soundVolume: 0 })
sources.length = 0
sound.playPhaseSoundNow('done')
await flush()
assert.equal(sources.length, 0, '提示音音量为 0 时不出声')
assert.equal(sound.tune.soundVolume, 0)
sound.restoreTuning({ soundVolume: 3 })
assert.equal(sound.tune.soundVolume, 1, '异常存档音量被夹到合法范围')
sound.restoreTuning({ soundVolume: 0.35 })
document.visibilityState = 'hidden'

sound.restoreOverrides({ sounds: { done: [] } })
sources.length = 0
sound.playPhaseSoundNow('done')
await flush()
assert.equal(sources.length, 0, '老存档的单相位静音对真实播放同样生效')
sound.restoreOverrides({ sounds: {} })

// ---- 3. 单相位「无声」与指定声音（3.7 声音库绑定） ----------------------------
assert.equal(sound.canPreviewPhaseSound('done'), true, '默认绑定有宠物音符可试听')
sound.setPhaseBubble('done', { text: '完成', sound: null })
assert.equal(sound.canPreviewPhaseSound('done'), false, '选「无声」后试听禁用')
sources.length = 0
audios.length = 0
assert.equal(sound.previewPhaseSound('done'), false, '无声相位试听不出声')
sound.playPhaseSoundNow('done')
await flush()
assert.equal(sources.length + audios.length, 0, '无声相位真实播放也不出声')

sound.setPhaseBubble('done', { text: '完成', sound: 'voice-1' })
assert.equal(sound.canPreviewPhaseSound('done'), true, '指定一段声音后能试听')
audios.length = 0
assert.equal(sound.previewPhaseSound('done'), true, '试听指定声音')
assert.equal(audios.at(-1)?.url, '/api/live2d-pet/sound-file/pet-a/voice-1', '声音库地址由 id 统一给')
assert.equal(audios.at(-1)?.volume, 0.35, '试听使用当前提示音音量')
assert.equal(audios.at(-1)?.plays, 1)
audios.length = 0
sound.playPhaseSoundNow('done')
assert.equal(audios.at(-1)?.url, '/api/live2d-pet/sound-file/pet-a/voice-1', '真实相位播放选中的声音')
sound.restoreTuning({ soundVolume: 0 })
audios.length = 0
assert.equal(sound.previewPhaseSound('done'), true, '音量 0 时试听仍出声')
assert.equal(audios.at(-1)?.volume, 0.35, '音量 0 的试听回落到 PREVIEW_VOLUME')
sound.restoreTuning({ soundVolume: 0.35 })
sound.setPhaseBubble('done', undefined)
assert.equal(sound.canPreviewPhaseSound('done'), true, '恢复默认绑定后重新可试听')

sound.restoreTuning({ soundVolume: 0 })
sources.length = 0
gains.length = 0
assert.equal(sound.previewPhaseSound('done'), true, '有声宠物即使总音量 0 也允许点试听')
await flush()
assert.equal(sources.length, 1, '默认试听走已解锁的 Web Audio')
assert.equal(gains.at(-1)?.gain.value, 0.35, '默认试听音量同样用 PREVIEW_VOLUME 兜底')
sound.restoreTuning({ soundVolume: 0.35 })

// ---- 4. 拖音量滑杆的试听：防抖到停手、按最终真实音量 -------------------------
sound.restoreTuning({ soundVolume: 0.4 })
frequencies.length = 0
ramps.length = 0
sound.applyTuning({ soundVolume: 0.4 })
sound.applyTuning({ soundVolume: 0.5 })
sound.applyTuning({ soundVolume: 0.6 })
await new Promise((resolve) => setTimeout(resolve, 350))
assert.deepEqual(frequencies, [440], '拖滑杆只在停手后响一次（不是每调一步都响）')
assert.equal(ramps.at(-1), 0.6 * 0.12, '调音量试听按最终真实音量（0.6 × 0.12）')

sound.restoreTuning({ soundVolume: 0 })
frequencies.length = 0
assert.equal(sound.previewVolumeSound(), false, '音量 0 时不给兜底声音')
assert.equal(frequencies.length, 0, '音量 0 时什么都不排')

// 整只宠物都没有音源：滑杆只给数字反馈，不出声也不报错。
sound.manifest.current.sounds = {}
assert.equal(sound.previewVolumeSound(), false, '宠物没有任何音符时调音量不出声')

console.log('PASS: 提示音默认静音/旧存档兜底/单相位无声/指定声音/音量与试听防抖')
