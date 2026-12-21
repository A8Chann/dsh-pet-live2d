---
name: client-state
description: >
  插件客户端（手写 React bundle）里跨 render / 跨 effect 共享状态必须用 ref，
  以及 useCallback 依赖数组漏项导致的"静默 undefined"。
whenToUse: >
  写或改 lib/client.js 的组件状态、把诊断/回调挂到控制器上、加 useEffect 或
  useCallback、出现"功能没反应但也不报错"时
---

# 客户端状态：ref vs 普通值

## 跨 render 存活的东西必须是 ref

`const x = ...` 和 `const x = { ... }` 在**每次重渲染时都重建**。
如果一个 effect 的依赖是 `[]`（挂 API、订阅），另一个是 `[ready, pet]`
（干活），两边闭包里的 `x` **不是同一个对象** —— 各改各的，读的那个永远是空的。

**这个错误我在同一天里犯了三次**，每次都表现为"功能正常但读数是 0/undefined"：

| 症状 | 原因 |
|---|---|
| `slotSelections()` 返回 undefined | 引用了组件作用域的 ref，却挂在控制器的 API 上 |
| `fidgetNow()` 永远不生效 | `fidgetLive` 是 `let`，每次 render 重置为 false |
| 摸鱼计数永远是 `{}` | `fidgetTally` 是普通对象，API 与 fire() 各持一个 |

规则：
- 要跨 effect / 跨 render 共享 → `useRef`
- 要在组件外（控制器的 API 对象）被读 → 在**组件的 useEffect 里挂载**，
  不要在控制器内部引用组件作用域的变量（那是 ReferenceError，
  但对外表现是**静默的 undefined，不是报错**）

## useCallback 的依赖数组漏项 = 闭包永远拿到旧值

`chooseSlotOption` 的依赖是 `[applyExpressions]`，**没有 `pet`**。
它在 catalog 还没加载完时就创建了闭包，于是永久持有 `pet === undefined`，
所有 `pet?.expressionSlots ?? []` 查询**静默地看到空数组**。

表现：点"写本本"什么都不发生；`clears`（要清另一个槽位）一直是坏的；
互斥选项永远不互斥。**全都没有报错。**

修法：要么把 `pet` 加进依赖，要么在回调里读 `petRef.current`（推荐后者，
避免每次 catalog 变化都重建回调和重新订阅）。

## 排查手法

"功能没反应但不报错"时，按这个顺序查：

1. 那个函数**真的被调用了吗**？在最顶端加一个 ref 计数器，读它。
2. 它读的状态**是同一个对象吗**？把关键值也暴露成诊断读一下。
3. 回调**依赖数组**里有没有它读的每一个外部值？
4. 是不是**作用域错了**（组件的东西被控制器引用，或反之）？

第 3、4 条都不报错，只能靠"把中间值暴露出来看"发现。

## 顺带：诊断本身也会骗人

计数器/标志位如果不是 ref，同样的坑会让人误判产品。
**加诊断时先用一个小探针确认诊断自己是对的**，再去改产品。

> 真踩过一次：`ambientDebug()` 写在**组件作用域的 effect** 里，读的却是控制器闭包里的
> `ambientTrace`/`currentGroup` → ReferenceError → 对外表现是**静默 undefined**，
> 探针里 `JSON.parse(undefined)` 当场崩掉。控制器作用域的读口就写在控制器里
> （跟 `mouthDebug`、`ambientDebug` 一样），组件作用域的才挂在组件的 effect 上。

## 模块级 store 的去重：**别拿 `===` 比每次新解出来的对象**

2026-10 issue #3（"打开右键面板后，面板和宠物一起持续闪烁"）的根因就是这个。

`layerStore` 的判重写的是：

```js
&& merged.binary === layerStore.value.binary      // ✗ 永远不相等
&& merged.download === layerStore.value.download  // ✗
```

而 `binary` / `download` 是**每次轮询 `response.json()` 新解出来的对象** —— 引用永远不同，
于是"去重"等于没有去重：`/layer` 每秒轮询一次 ⇒ **每秒通知一次订阅者** ⇒ 宠物本体、
右键面板、设置页与官方「插件」页那一节**全部每秒重渲染**。改成按内容比（`sameJson`）之后
实测：store 通知 **1.00 次/秒 → 0.00**，宠物重渲染 **1.8 次/秒 → 0.2**。

两条通用教训：

* **凡是 `JSON.parse`/`response.json()` 出来的值，判重一律按内容**（键顺序不该参与比较）。
  引用比较只对"我们自己 setState 进去的那份"成立。
* **"每秒重渲染"本身不写 DOM** —— 我第一版探针数 DOM 变更，得到 0 次，差点把这条判成
  "没问题"。判据必须是**真实的重渲染次数**（注入计数器），不是 DOM 变更数。
  见 `tools/browser-test/cdp-rendercount.mjs`（它会故意把 bug 放回去验自己抓得住）。

⚠️ 但也要**克制结论**：上述重渲染修掉了，可"面板 + 宠物一起闪"的**可见**成因没有完全定案
—— 实测 root 的 `visibility`、面板重挂载、canvas 重建、鼠标在面板上移动，四项在修前修后
都是 0 变化。所以那条修复是**消除了一处每秒全量重渲染**（真 bug、已钉住），不等于
"用户看到的闪已经 100% 复现并归因"。别把"我修了一个真问题"写成"我复现了用户那个现象"。

## 跟随宿主主题：读侧边栏的底色，别读 class

面板/气泡是插件自己的表面，宿主有浅色深色两套主题，写死一套必然有一边瞎。做法：

- 基准取 **`[data-pane="sidebar"]`** 的 computed `backgroundColor`（项目规则：主题色一律
  以它为准）；取不到就往外套 `[data-pane]` → `body` → `html`，**全透明也算取不到**。
- 用亮度判深浅（`0.299R + 0.587G + 0.114B`，中值 0.5）。全取不到时按**浅色**处理
  （DSH 默认浅色，猜深色会先闪一下黑面板）。
- 结果写成根节点上的 `data-theme`，配色走 `--pp-*` 一组 CSS 变量。
- **宿主换主题的方式不止一种**（换 class / 换 data 属性 / 直接改 style），所以
  `class`/`style`/`data-theme`/`data-mode` 四种属性都用 MutationObserver 盯着，
  另加一个低频兜底轮询 —— 漏一次就会一直显示错的那套。

## 设置正文只有一个去处

设置正文（`PetSettingsBody`）挂在 **DSH 设置页那一节**（host 注册的 `settings.section`
slot，ID `pet-settings`）。右键面板里那份在 2.0.0 去掉了 —— 两处共用同一份模块作用域
store，同时开两个界面也不会打架，但没必要留两份入口。

两条硬约束：

- 必须 `h(PetSettingsBody)` **渲染**，不能 `...PetSettingsBody()` 直接调用：直接调用会把
  它的 hooks 算到 `Pet` 头上，hook 数量一变就抛 "Rendered more hooks than during the
  previous render"，React 会把**整只宠物**卸载。
- 样式作用域是 `[data-pet-settings]`（那一节渲染在宠物根节点**之外**，
  `[data-dsh-live2d-pet] ...` 那套选择器碰不到它）。

## 官方「插件」页：卡片元信息 + `plugins.bundle.config`（3.3.0 加的那一节）

侧栏「插件」页上那张卡片的三样东西（标题 / 描述 / 图标）**不是页面读 `package.json` 拼的**，
而是宿主的 `dsh-app-boot` → `readPluginMeta()` 读出来、经 `pluginInventory/list` 的 `meta`
字段送给页面。所以要让它们出现，得往**包里**加东西，不是改界面：

| 界面元素 | 来源 | 写法 |
|---|---|---|
| 标题 / 描述 | `<specifier>/locale/<lang>.json` 里的 `meta.title` / `meta.description` | 必须有 `locale/en.json`，其余同目录（`zh.json`…）；`exports` 要导出 `"./locale/*.json"` |
| 图标 | `package.json` 的 `"icon": "./icon.png"`，或导出的 `./icon` | 包内相对路径；SVG/PNG/JPEG/WebP ≤256 KiB；页面渲染成 `<img width=36 height=36>` + `object-fit:contain` |

**图标就用托盘那套美术**（3.3.1 定下来的）：第一版我手画了个 SVG，用户一句"太丑了，为什么不用
托盘的 icon"就否了 —— 卡片上要的是**这只宠物本人**，不是抽象图形。做法是拿
`dsh-live2d-pet-desktop/src-tauri/icons/icon.png`（1323×1154、573 KB、带透明边）裁一版 256×256：

- 尺寸必须自己算：573 KB **超过宿主 256 KiB 上限**，而且 1323×1154 不是正方形；
- **裁脸，不要整只**。整只缩到 36px 是一团蓝（托盘 32px 能用是因为那里只有它一个图标，
  插件页旁边都是干净的字形）；脸的特写在 36px 下仍认得出。
- 工具：`dsh-live2d-pet-desktop/tools/make-plugin-icon.ps1`（GDI+，先按 alpha 求墨迹包围盒，
  再出 `face` / `face-l1..l3` / `face-r1..r2` / `upper` / `full` 各版 + 各自的 36px 预览
  + 一张对照拼图 `sheet-face.png`）。
  **最终选的是 `face-l3`**（裁切窗口在墨迹框 40% 处：头占满 36px 的框、又没切掉要紧的地方）：
  `... -Size 256 -Pick face-l3` 会直接把它装成 `dsh-live2d-pet/icon.png`。
- 位置是**口味**问题，别自己拍：先出对照图给人指（我第一版按墨迹框居中裁，用户当场说"往左挪一点"，
  于是把 0.40 / 0.44 / 0.48 / 0.52 / 0.56 / 0.60 六个位置连 36px 预览拼成一张图让他挑）。

判据（`probe-plugin-page-meta.mjs` 里已经钉住）：**PNG 的 IHDR** 读宽高（正方形且 ≥128）、
colorType 带 alpha（不能自带白底）、data URL 解码后与磁盘逐字节相同、≤256 KiB。

配置区注册进 `plugins.bundle.config`，**键就是组合包的包名**（这里是 `dsh-pet-live2d`）：

```js
ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register(
  { name: 'plugins.bundle.config', key: PACKAGE_NAME },   // 键写错 = 注册成功但页面什么都不多
  () => h(PetPluginConfig, null)))
```

四个坑：

- **键写错不报错**：页面按包名派发，查不到这个键就整节不渲染（症状是"注册上了、页面没变化"）。
- 用 `slots.inject` 而不是"apply 里直接注册"：插件页是**懒挂载**的面板，它的子 slot 在页面
  注册时才声明；`inject` 会等到那一刻（页面关掉/重开也跟着走）。
- 这一节的渲染函数和设置正文一样跑在**宠物组件之外**，不许读组件内的 ref/state。
- 样式直接复用 `[data-pet-settings]` 作用域（里面再套 `data-pet-plugin-page` 做微调），别另写
  一份卡片 CSS —— 两份会慢慢长得不一样。

**设置正文仍然只有一个家**（DSH 设置页）：插件页那一节是"常用开关 + 显示位置"，写的是同一份
共享设置（`persistShared` → `%DSH_HOME%\pet-settings.json`）；相位台词、池子编辑器、文案不搬过去。

测试 harness（`tools/browser-test/harness.js`）的假 `ctx.slots.register` 原来只按 `meta.id`
收注册 —— keyed 槽没有 `id`，于是它会静默记成 `sections[undefined]`，driver 找 `["dsh-pet-live2d"]`
永远是 undefined。现在按 `meta.key ?? meta.id` 收。


## 漫画对白定位

气泡复用所有台词的 `say`，在自身 effect 中读取控制器现有 `headBox` / `modelToStage`，
不写模型参数。`headBox` 是为摸头扩过的交互盒，顶边高于可见头发，不能直接把它当头顶；
对白锚点取盒内上半部两侧，每句话只采一次并归一化到舞台比例，存入 ref；
呼吸、摇头期间不重采。气泡用 fixed 视口坐标，位置变化走 CSS 缓动，优先保持原侧，
空间不足且另一侧能容纳时才换边。布局随台词、位置、尺寸、设置和视口变化重算，直接写气泡 DOM，
不为布局另开整只宠物的状态更新或轮询。偏移设置最后仍受视口边界约束。
气泡比例统一用 `speechScale(size)`（以 300px 桌宠为基准，12px 最小字号、1.4 倍上限），
字体由 CSS 变量设置，内边距／宽度／圆角／尾巴用 em，位置间隙也用同一比例；
不用 transform 缩放气泡，确保 ResizeObserver 量到的尺寸就是实际边界。

纯 node 布局回归：`tools/browser-test/test-speech-layout.mjs` 直接执行真实布局 effect，验证锚点、换边与缩放边界。
浏览器验证：`tools/browser-test/cdp-speech.mjs` 读真实布局、台词与命中结果，并以失败退出码收尾；
截图只用于人工看样式。桌面端要重建后才能使用更新的内嵌客户端。

## DSH 0.3.0-rc.4：Cordis 子服务要显式注入，不能从 `ctx.get("uiSession")` 上直接点

**症状**：升级到 DSH 0.3.0-rc.4 后，插件页提示「本页面的插件未能完成同步；服务端的启用状态保持不变」，
下面是 `dsh-pet-live2d cannot get property "uiSession.sessionStatus" without inject`。服务端
`list_bundles` 里 bundle 明明已经是 `enabled: true`、宿主行也是 `active`，只是浏览器里的客户端半区
激活失败并回滚，于是看起来像"这个插件怎么都启用不了"。

**根因**：`uiSession` 由 `UiSession` 服务提供，`sessionStatus` 是另一个插件挂在它下面的
Cordis 子服务（`super(ctx, 'uiSession.sessionStatus')`）。`ctx.get("uiSession")` 拿到的是带
tracker 的追踪代理；再读 `.sessionStatus` 时 Cordis 4.2.1 会按调用者的 `inject` 表检查子服务。
插件的顶层 `inject` 只有 `["slots"]`，于是抛错。旧版/其他插件的环境里可能恰好不抛，别把
"在别处能跑"当成没问题；rc4 的"启用"动作会走 HMR 重新挂载客户端，异常直接被插件页报出来。

**正确写法**：把可选的会话状态监听放进子作用域，并同时声明父服务和子服务：

```js
ctx.inject(["uiSession", "uiSession.sessionStatus"], (scope) => {
  const sessionStatus = scope.uiSession.sessionStatus
  scope.effect(() => sessionStatus.subscribe(read), "live2d-pet: pending interaction watch")
  read()
})
```

不要写 `ctx.get("uiSession").sessionStatus`，也不要只把 `uiSession.sessionStatus` 加到顶层
`inject` —— 后者会让没有这个子服务的老版本 DSH 整只插件都不激活；用 `ctx.inject` 子作用域，
服务在就监听、服务没了/老版本没有就只少这一项提醒，宠物照常加载。

**验证**：纯 node 回归 `tools/browser-test/test-client-inject.mjs` 用假 ctx 复现注入守卫
（旧写法会抛同样的错，已确认测试在旧代码上失败），走真实状态表回调断言 `waiting`/`asking`/
`thinking` 本地相位事件与取消订阅；真机验证要刷新 DSH 页面看插件页不再出现红条、桌宠重新出现。
`node dsh-live2d-pet-desktop/tools/check-client-tdz.mjs` 也仍应通过。
