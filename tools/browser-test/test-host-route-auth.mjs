// DSH 0.3.0-rc.4 的 WebServer 路由默认要求认证：桌面壳 --attach 直连回环 API，
// 不带 Electron 的 dsh-desktop-session Cookie / Token Cookie。插件路由必须显式匿名，
// 同时自己的回环围栏仍然要拦住非本机 peer。
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PLUGIN } from './paths.mjs'

const { API, buildRoutes } = await import(pathToFileURL(join(PLUGIN, 'lib', 'index.js')).href)
const fakeHub = { on() {}, emit() {}, snapshot() { return { phase: 'idle', detail: '' } } }
const fakeDisplay = {}
const full = buildRoutes(fakeHub, fakeDisplay, join(PLUGIN, '..', '.tmp', 'route-auth-home'))
const minimal = buildRoutes(fakeHub)

const expected = [
  API + '/catalog', API + '/asset', API + '/runtime', API + '/events', API + '/layer',
  API + '/settings', API + '/sound', API + '/sounds', API + '/sound-file',
]
assert.deepEqual(full.map((route) => route.path).sort(), [...expected].sort(), '路由表齐全')
assert.deepEqual(minimal.map((route) => route.path).sort(),
  [API + '/catalog', API + '/asset', API + '/runtime', API + '/events'].sort(),
  '不接显示层/设置目录时仍生成核心四条')

for (const route of [...full, ...minimal]) {
  assert.equal(route.auth, 'anonymous', route.path + ' 必须显式匿名，否则 rc4 默认 required 回 401')
  assert.equal(typeof route.handler, 'function', route.path + ' 有 handler')
}
assert.equal(new Set(full.map((route) => route.path)).size, full.length, '路由 path 不重复')
assert.equal(full.find((route) => route.path === API + '/catalog').kind, 'exact')
assert.equal(full.find((route) => route.path === API + '/asset').kind, 'prefix')

// 匿名 ≠ 对局域网开放：除公开运行时静态文件（vendor / Cubism Core，本来就没有数据）
// 外，每个 handler 入口的 loopbackOnly 围栏都还在。
for (const route of full.filter((item) => item.path !== API + '/runtime')) {
  const response = {
    status: 0, headers: undefined, body: undefined,
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(body) { this.body = body },
  }
  const request = {
    method: 'GET', headers: {}, socket: { remoteAddress: '10.0.0.8' },
    url: route.path, on() {}, async *[Symbol.asyncIterator]() {},
  }
  await route.handler(request, response)
  assert.equal(response.status, 403, route.path + ' 的非回环请求应被 403 拒绝')
}

console.log('PASS: 插件 9 条 API 路由显式 auth:anonymous（桌面壳 --attach 无 Cookie 可读），非回环 peer 仍 403')
