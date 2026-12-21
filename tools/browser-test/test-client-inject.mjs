// 客户端插件能在 DSH 0.3.0-rc.4 启用：子服务必须显式注入（纯 node，不需要浏览器）。
//
// 症状：更新到 dsh 0.3.0-rc.4 后，插件页提示
//   「本页面的插件未能完成同步；服务端的启用状态保持不变。
//     dsh-pet-live2d cannot get property "uiSession.sessionStatus" without inject」
// 根因：`applyPendingInteractionWatch` 先 `ctx.get("uiSession")`，再在返回的 Cordis
// 追踪代理上直接点 `.sessionStatus`。子服务不经过 `inject` 声明时，Cordis 4.2.1 的
// 代理会抛错，整个客户端插件激活失败；服务端其实已经是 enabled，所以看起来是"无法启用"。
//
// 这个测试用最小的假 ctx 复现那道注入守卫：
//   * `ctx.get("uiSession").sessionStatus` 一碰就抛（旧写法会当场失败）；
//   * 只有 `ctx.inject(["uiSession", "uiSession.sessionStatus"], …)` 的子作用域里，
//     `scope.uiSession.sessionStatus` 才能拿到状态表；
//   * 状态表变化时发出本地相位事件，取消订阅后不再发。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { join } from 'node:path'
import { PLUGIN } from './paths.mjs'

const store = new Map()
const events = []
class FakeCustomEvent {
  constructor(type, init) {
    this.type = type
    this.detail = init?.detail
  }
}
const window = {
  location: { protocol: 'http:', host: 'localhost', origin: 'http://localhost' },
  localStorage: {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
    removeItem: (key) => store.delete(key),
  },
  addEventListener() {},
  removeEventListener() {},
  setTimeout,
  clearTimeout,
  CustomEvent: FakeCustomEvent,
  dispatchEvent(event) {
    events.push(event)
    return true
  },
  __ModuleLoader__: {
    load: ({ factory }) => {
      window.plugin = factory(() => ({ createElement: () => null }))
    },
  },
}
const document = {
  getElementById: () => null,
  createElement: () => ({ setAttribute() {}, appendChild() {}, style: {} }),
  head: { appendChild() {} },
  body: { appendChild() {} },
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
  removeEventListener() {},
}

const source = readFileSync(join(PLUGIN, 'lib', 'client.js'), 'utf8')
const seam = '  exports.apply = apply;'
assert.equal(source.split(seam).length, 2, '客户端测试入口只能有一处')
runInNewContext(source.replace(seam, '  exports.testInject = { applyPendingInteractionWatch };\n' + seam), {
  window,
  document,
  console,
  Map,
  Set,
  Promise,
  fetch: () => Promise.resolve({ status: 404 }),
})

// ---- 假的 Cordis 子服务守卫 ---------------------------------------------------
let snapshot = new Map([
  ['session-1', { pendingInteraction: { kind: 'approval', key: 'approval-1' } }],
])
const listeners = new Set()
const sessionStatus = {
  getSnapshot: () => snapshot,
  subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
}
const injected = []
// 旧写法碰到它就会炸，消息与真实 DSH 页面上看到的一致。
const unguardedUiSession = {
  get sessionStatus() {
    throw new Error('cannot get property "uiSession.sessionStatus" without inject')
  },
}
let disposeWatch
const ctx = {
  effect(fn) {
    const dispose = fn()
    return dispose
  },
  get(name) {
    return name === 'uiSession' ? unguardedUiSession : undefined
  },
  inject(deps, callback) {
    injected.push([...deps])
    assert.ok(deps.includes('uiSession'), '读取 uiSession 必须声明注入')
    assert.ok(deps.includes('uiSession.sessionStatus'), '读取 uiSession.sessionStatus 必须声明注入')
    const scope = {
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') disposeWatch = dispose
        return dispose
      },
      get uiSession() {
        return {
          get sessionStatus() {
            if (!deps.includes('uiSession.sessionStatus')) {
              throw new Error('cannot get property "uiSession.sessionStatus" without inject')
            }
            return sessionStatus
          },
        }
      },
    }
    callback(scope)
    return { dispose() {} }
  },
}

const applyWatch = window.plugin.testInject.applyPendingInteractionWatch
assert.equal(typeof applyWatch, 'function', '测试入口导出了待审批/待回答监听器')
assert.doesNotThrow(() => applyWatch(ctx), '客户端插件不应在注入守卫上抛错')
assert.deepEqual(injected, [['uiSession', 'uiSession.sessionStatus']],
  '通过子作用域显式注入 uiSession 及其 sessionStatus 子服务，而不是绕过守卫直接点属性')
assert.equal(listeners.size, 1, '订阅了会话状态表')
assert.equal(events.at(-1)?.detail.phase, 'waiting', '待审批 → waiting 本地相位事件')

// 待审批变成待回答 → asking
snapshot = new Map([
  ['session-1', { pendingInteraction: { kind: 'question', key: 'question-1' } }],
])
for (const listener of [...listeners]) listener()
assert.equal(events.at(-1)?.detail.phase, 'asking', '待回答 → asking 本地相位事件')

// 清空待处理交互 → 回到 thinking
snapshot = new Map()
for (const listener of [...listeners]) listener()
assert.equal(events.at(-1)?.detail.phase, 'thinking', '待处理清空 → thinking 本地相位事件')

// 宿主卸载 / 服务替换时取消订阅，不留下悬挂监听
assert.equal(typeof disposeWatch, 'function', '监听器注册返回了可释放的清理函数')
disposeWatch()
assert.equal(listeners.size, 0, '清理后不再持有状态表监听')
const before = events.length
snapshot = new Map([
  ['session-1', { pendingInteraction: { kind: 'approval', key: 'approval-2' } }],
])
for (const listener of [...listeners]) listener()
assert.equal(events.length, before, '取消订阅后不再派发本地相位事件')

console.log('OK  会话状态表通过显式注入接入；旧版不检查注入守卫的写法已被测试拒绝')
console.log('CLIENT-INJECT-NODE OK')
