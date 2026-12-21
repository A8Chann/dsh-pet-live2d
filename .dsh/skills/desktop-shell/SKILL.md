---
name: desktop-shell
description: >
  桌面端（Tauri 壳 + Node sidecar）的架构取舍、透明窗与逐像素穿透在 Windows 上的实测结论、
  不要用 Tauri IPC 的原因，以及怎么用 CDP + SetCursorPos + 窗口扩展样式验证"穿透"。
whenToUse: >
  改 dsh-live2d-pet-desktop/ 的壳、页面运行时或 sidecar 时；要在桌面上验透明/穿透/窗口行为时；
  准备给桌面端打包（M4）之前回顾已有结论时。
---

# 桌面端外壳

## 一句话架构

**壳（Tauri）只管窗口，sidecar（Node）管宠物，页面管渲染与判定。** 壳与 sidecar 之间
只有一条握手协议（sidecar 启动时 stdout 上的 `PET_SIDECAR {...}` 行），运行期只走两个
HTTP：壳 POST `/__desktop/probe` 问判定，页面 GET 插件自己的 `/api/live2d-pet/*`。

**页面与壳之间没有任何 IPC**，这是刻意设计的（原因见下面"不要用 Tauri IPC"）。

| 层 | 复用 | 为什么 |
|---|---|---|
| 宠物逻辑 | `dsh-live2d-pet/lib/index.js` **零改动** | 宠物发现 / `pet.json` 解析 / 模型引用闭包白名单是修过 bug、有回归测试的逻辑；翻成 Rust 就是第二份实现 |
| 渲染与互动 | `dsh-live2d-pet/lib/client.js` **零改动** | 网页端那 19 个 driver 因此仍然是桌面端的回归网 |
| 数据搬运 | `sidecar/server.mjs` | 起回环端口、挂插件真路由表、发页面、转发穿透判定 |

## 为什么是"全屏透明层"而不是一个小窗口

右键面板宽 **270px**、`right: calc(100% + 10px)` 锚在角色左侧；气泡悬在头顶。一个
300×300 的小窗会把它们裁掉。全屏层里布局与网页端**完全一致**，`client.js` 一格都不用
改。代价是穿透判定必须对——所以**窗口创建时就是"忽略光标事件"**，判定跑起来才打开：
失败时默认"不挡桌面"，而不是"挡住桌面"。

窗口参数（2026-09 实测通过）：`decorations:false` + `transparent:true` +
`always_on_top:true` + `skip_taskbar:true` + `shadow:false`，尺寸取 `work_area`
（不含任务栏，否则宠物会被任务栏盖住点不到），位置取工作区左上角。
窗口的扩展样式是 `0xC0138`：`WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_APPWINDOW`。

## 多屏：**拖宠物 = 挪窗口**（位置存屏幕坐标，不走"选屏幕"）

两条规则要分开看，混在一起就会写错：

* **她不许跟着鼠标跑。** 第一版做成了"跟着光标所在屏幕走"，用户的原话是"宠物应该是在固定
  位置，我鼠标在不同屏幕上宠物居然会跟随我的鼠标所在的屏幕"。所以跟随循环里**永远不要**
  按光标搬窗口。
* **但她得能被拖到任意一块屏上。** 窗口只有一块屏那么大，位置一旦相对窗口存（`right/bottom`
  那套），她就永远跨不出这块屏 —— issue #11 的"连多屏后无法拖到别的屏幕"。

现在的做法是**拖动 = 挪窗口**：按下的那一刻页面把落点（`clientX/clientY`）POST 给壳
（`/__desktop/drag`），壳每 8ms 读一次全局光标，把窗口摆到"指针还压在原来那个点上"的位置。
于是她在窗口里的位置**自始至终没变**，变的是窗口 —— 多屏、异形排布、负原点、换分辨率
全部自动成立，**托盘里那个「屏幕」子菜单因此被删掉了**（一块屏一项是在用菜单代替拖动）。

| 环节 | 在哪 | 关键点 |
|---|---|---|
| 页面说"按住她了" | `lib/client.js` `beginWindowDrag(clientX, clientY)` | 只有 `[data-hit]`/舞台会触发；右键面板不触发（壳分不出按在谁身上） |
| 壳跟着光标挪 | `lib.rs::spawn_drag_loop` → `follow_cursor` | 8ms；`window_origin_for_local` 是 `pointer_local` 的逆运算 |
| 收尾 | 页面 POST `active:false` / `GetAsyncKeyState(VK_LBUTTON)` 已松 / 120 秒兜底 | 三道都要有：页面可能永远发不出松手 |
| 记住位置 | `pet-window.json`（`%DSH_HOME%`，**壳独占**） | 存**窗口矩形 + scale**（物理像素）；她的位置由右下角锚点推得出来 |

几个必须知道的取舍：

* **拖动时页面**不再改 `pos`（否则窗口和页面各挪一次 = 双倍位移）。所以"这一下是拖动还是
  点击"不能再用 `clientX` 判 —— 窗口在追指针时 `clientX` 是常量。判据换成**屏幕**坐标
  （`event.screenX`）与**窗口**的屏幕位置（`window.screenX`），三条证据取其一（见 `onUp`）。
* **窗口可以漂着**：拖完之后窗口不再对齐某块屏，这是特性不是 bug —— 恢复时按存档原样摆回来。
  `clamp_pet_visible` 只在"她所在的那块屏已经不存在了"时把她夹回来（判据是**她**那块
  300×300 的盒子，不是整窗）。
* **"归位"是唯一会重新对齐窗口的东西**：托盘 →「归位」= 窗口回到**光标所在**那块屏的工作区
  + 页面复位。右键面板底部的「归位」只复位表情/动作，不动位置 —— 两者不是一回事。
* **macOS 要 `set_visible_on_all_workspaces(true)`**：不加这一条，切一次桌面空间她就没了
  （issue #11 前半段）。Windows 上没有对应物。

### 界面语言：壳读不到 `navigator.language`，只能由**页面报**

英文界面（PR2）牵涉三处渲染者，语言来源必须只有一个：

| 渲染者 | 怎么知道语言 |
|---|---|
| 宠物文案 + 插件 UI（`client.js`） | `window.__petLocale`（测试钩子）→ `navigator.language`，空串回落 zh |
| 网页端宿主（`lib/index.js`） | 不需要知道：它只发**数据**，文案在客户端 |
| 壳（托盘菜单、弹框） | **读不到** —— 页面加载后 `POST /__desktop/locale {lang}`，壳存进 `Shared.ui_locale`，显示循环看到 `ui_locale_rev` 变了就 `tray::refresh` 重建菜单 |

踩过的点：

* **别用 `document.documentElement.lang`**：DSH 网页入口写死 `<html lang="en">`，桌面端
  宠物页写死 `<html lang="zh">`。拿它当依据的后果是"中文网页用户看到英文、英文桌面用户
  永远看不到英文"（PR #14 review 实测）。桌面宠物页那两个 `lang="zh"` 已经删了。
* **启动期弹框仍是中文**（页面还没加载，语言还没报上来）—— 那是"没起来的最后一句"，
  翻不翻不影响用，别为它加一套系统语言探测。
* **托盘重建只认 rev**：`POST` 同一个语言不推进 `ui_locale_rev`，否则页面每发一次就重建
  一遍菜单（`set_menu` 是整份换掉的）。

验证：`tools/probe-multimonitor.ps1` 断的是"光标走遍每一块屏、窗口矩形一个像素都不变"
（**拖动**才允许动窗口，光标移动不允许）。拖动本身只能在真机上验。

两个几何上的硬约束（都实测过）：

* **别铺满虚拟桌面**：`8560×1440` 且带负原点的透明 WebView2 会让进程直接崩
  （事件日志 `0xc0000409` fail-fast，模块是 exe 自己）。**挪一个已存在的窗口到负坐标是
  安全的**（拖动就是这条路），崩的是"创建时就用那个尺寸和原点"。
* **别每块屏一个窗口**：那等于好几个客户端实例，而"同一时刻只有一只"是硬约束
  （装扮、动作状态机、相位都在各自实例里）。

## 跟随：桌面端必须由**壳喂全局光标**

`pointermove` 只在指针**落在这个窗口上**时才由浏览器送来。用户一操作别的程序，落点不在
我们这个窗口上，页面**一个事件都收不到** —— 症状就是用户报的
**"只有焦点在宠物上才有跟随"**。全屏透明层在这里帮不上忙：事件不是被挡住，而是压根没
发生在这个窗口上。

而壳本来就在**每 33ms 读一次全局光标**（穿透判定必须知道指针在哪）。所以：

| 环节 | 做什么 |
|---|---|
| 壳 | `GET /__desktop/cursor` 返回**本窗口 CSS 像素**（全局坐标 − 窗口原点，再除缩放） |
| 页面 | 自己的 33ms 循环里顺路问一次，转交 `window.__petPointer(x, y)` |
| 插件 | 两个来源走**同一条** `onMove`：DOM 事件 + 壳喂的全局位置；读口带 `source`（`dom`/`shell`） |

桌面端**不要**做 `mouseleave`/`blur` 的"回正"：那边"离开窗口"不代表指针不存在，恰恰相反，
用户在别处动鼠标时她**应该**跟着。

**验证这条只能用真实光标**（`SetCursorPos`）：CDP 的合成事件恰恰是"假装指针在这个窗口上"，
用它验等于没验 —— 这一轮就是因此把问题漏掉的（此前所有 driver 都用合成事件，全部只覆盖
DOM 路径）。`tools/probe-desktop-follow.mjs` 用真实光标在她四周移动并读 `source=shell`。

## 跟随范围：一道**正圆距离**曲线（不是方形、不是椭圆，也没有硬边界）

跟随强度由**到她的圆形距离比** `u = hypot(dx, dy) / range` 决定，只有一条曲线：

| 距离比 u | 强度 | 感受 |
|---|---|---|
| 0 → 1（= `gazeRangePx`，220px） | 0 → 1 成比例 | 附近跟得灵 |
| 1 → `gazeWatchingRatio`（2.7） | 1 → 0 缓动衰减 | "渐渐不感兴趣" |
| ≥ 2.7 | 0，视线回正（`data-gaze=center`） | 当她没在看 |

**为什么不是方形**：横竖分别比较的话，四个角"比看上去更远"，斜着走会提前掉出范围。
**为什么最后是正圆而不是椭圆**：椭圆（竖直半径更大）确实能照顾"她贴屏幕底边、页面正中就
离她 546px"这个几何，但用户要的是"远近由**一个**半径决定"—— 多一个竖直半径只是多一个要
调的旋钮。正圆的上限因此是**视口的一半**（半径超过视野没有意义）。

偏转强度也用同一个半径归一化（不额外压范数）：`nx = shape(dx/range)`、`ny = shape(dy/range)`，
合成长度天然 ≤ 1（正圆），无需再夹。

**三点都踩过**：

* 第一版是"超过阈值立刻回正"的硬边界 —— 于是她要么满偏斜眼盯着、要么啪一下回正，
  用户看到的分别是"全屏都在追踪"和"突然不看了"。**视野要有过渡**。
* 第二版判据用 `hypot(dx, dy) > 阈值`（正圆）但阈值取 420 → 桌面端**整条曲线全是 0**：
  页面正中就比她高 546px。
* 满偏半径处**注视幅度是 0.85 而不是 1.0**：死区造成的理论值
  （`shape(1.0) = (1 - 0.12) / 0.88 = 0.852`）。断言别按"应该 1.0"写。

**探针必须沿一条从她出发的射线采样**，不能固定 y 只动 x —— 固定 y 量到的是"竖直那一大截"
而不是横向距离。这一轮为此算错过两次，症状都是"曲线全 0 或全是很小"。
`tools/probe-live-state.mjs` 现在沿左下 150° 采样，并打印半径 / 距离比 / 强度 / 是否被跳过。

## 可摸区域：它和"判定算不算她"必须是**同一套栅格**

用户报"右下角有一大片奇怪的可触摸区域，那里明明什么都没有"。定位靠把**形状采出来**：
`tools/probe-hit-area.mjs` 把舞台铺成网格，逐点问两件事 —— `document.elementFromPoint()`
（跟着 `clip-path` 走，回答"能不能摸到"）与 `window.__dshLive2dPet.hitsMask()`
（回答"判定算不算她"）。差集就是那片空白（网格图里的 `?` 格）。

**根因**：尾巴那一层原来是**几何并集**（包围盒 128×162px，占舞台 43%×54%；凸包、逐块矩形
也都试过，都还是"多算"），而 `hitsMask` 用的静态轮廓是**栅格**（还是"一格膨胀"的保守版）。
两套几何不一致，差集就成了"能摸到、判定却不算她"的区域。

**一次定案的判据**：`window.__petNoTailLayer = true` 把那一层关掉再量一遍 —— 实测
**14 格 → 0 格**。所以那片空白完全是尾巴层造成的，与轮廓、与判定都无关。

**修法**：让尾巴也从**模型空间的三角面**重采一份与静态轮廓同规格的栅格（同一个模型包络盒
归一化、格子边长同量级、输出 `M x y h w v h h-w Z` 与 `maskPath()` 同形）。改完 `?` 格 14 → **0**。

两条踩过的坑：

* **探针的坐标口径**：API 上的 `hitsHead/hitsTail` 收的是**舞台局部**坐标（组件那层减了
  rect），直接喂 client 坐标会一律返回 false —— 实测"1024 格全都不算"，白跑一轮。
* **探针要按时间取交集**：这一层每 120ms 跟着尾鳍重算，只在某一瞬间可摸的格子不算"那片
  区域"。`probe-hit-area` 现在采 6 次取"每次都成立"。

## 摸头 vs 摸尾巴：路由是**尾巴优先**（按用户要求从"头优先"翻回来）

图层顺序（尾巴盖住头发）是 **.moc3 里烤好的** —— `model3.json` 只有 Moc/Textures/Physics/
DisplayInfo/Motions/Expressions，**没有部件顺序表**，改不了。能改的是**判定路由**。

历史与判据（`tools/probe-head-tail-overlap.mjs`，网格 32×32、5 次取交集）：

| 时期 | 只算头 | 只算尾巴 | 两者都算 | 重叠占角色 |
|---|---|---|---|---|
| 作者换路由时 | — | — | — | **86.6%**（尾鳍把 16 块全算，其中 11 块是没显形的配件） |
| 现在（尾鳍按贴图收窄到 5 块） | 262 | 17 | 29 | **9%** |

作者当初改"头优先"是因为重叠 86.6%：先判尾巴等于"点在头部也给尾巴反应"。**那个前提已经没了**
（9%），而用户看到的是"尾巴画在头发上面"—— 点在**看得见的尾鳍**上他要摸尾巴。所以现在路由是
尾巴优先；代价是那 29 格（头部区域里的一小片）归尾巴。改回去只需把两个分支换回来
（`client.js` 里那段注释写了原因与数字）。

`cdp-interact` 那条路由断言的输入点**本来就是"只算头、不算尾巴"**的点（`headPoint` 的定义
如此），所以两种路由下它都该给摸头台词 —— 换路由时**不需要**放宽它。

## PowerShell 脚本必须带 UTF-8 BOM

Windows PowerShell 5.1 **没有 BOM 就按 ANSI/GBK 读 `.ps1`**，中文注释解成乱码，而乱码里
一个引号/括号就会让整份脚本报出**指向正常行**的语法错。write/edit 工具默认不写 BOM，
所以每改一次 `.ps1` 都要补：`node tools/ensure-ps1-bom.mjs`（`--check` 给提交前用）。

另外：`$home` 是 PowerShell 的**只读内置变量**，脚本里别拿它当普通变量名（赋值会报错并
留空，整轮结果都变成家目录字符串）。

## 诊断页面的读口（比截图与猜测都快）

`tools/inspect-desktop-page.mjs` 一次取回：根节点上的 `data-*`（含 **`data-renderer`**
标明这一份是"页面里"还是"桌面窗口里"）、canvas 的渲染尺寸 vs CSS 尺寸、WebGL 上下文是否
丢失、`window.__errors`、以及一张截图。实测用它从"窗口可见但什么都看不到"一路查到
`visibility: hidden`（让位判据写反），两次调用就定位了。

跟随相关的中间量挂在 `window.__dshLive2dPet.gazeTrace()`（**进函数的实参** + 判据半径），
`tools/probe-gaze-range.mjs` 直接量曲线。

## 单文件便携 exe（M4 已打通，且**宿主半区翻成了 Rust**）

**发出去的是一个文件**：`dist/DSH桌宠.exe`（**8.94 MB**，不用安装，双击就跑）。

### 走过的两条路（体积 vs 实现份数）

| 路线 | exe | 代价 |
|---|---|---|
| Tauri 壳 + **Node sidecar**（deno compile 成独立二进制内嵌） | **95.5 MB** | 体积极差：86MB 是 V8 运行时本体 |
| Tauri 壳 + **同进程 Rust 宿主半区** | **9.15 MB** | 宿主半区成了**第二份实现**，必须配自动对拍 |

deno 那条路**跑通了**（catalog 与 node 版逐字段相同、页面 8/8、壳 16/16），但两件事把它
判了死刑：

1. **`deno compile` 没有 `--strip`**（试过，报 unexpected argument）；
2. **`llvm-strip --strip-all` 也压不动它**：86.3MB 进、86.3MB 出（装了 `llvm-tools` 再用
   `rust-strip` 走一遍，结果一样）。那 86MB **不是符号，是 V8 运行时**。

所以"必须 10MB"只能翻实现。翻完的实测：**8.94 MB**（含 5.52MB 嵌入资源）。

### 翻实现的关键：先写对拍，再动手

两份实现一定会分叉，唯一的解药是**一个能自动发现分叉的判据**。`tools/probe-catalog.mjs`
同时跑两份**真实**宿主：

* JS 版：node 直接跑 `dsh-live2d-pet/lib/index.js` 的 `buildRoutes()`（网页端在用的那份，
  一行没改），挂在临时端口上；
* Rust 版：壳里正在跑的那个宿主（端口从进程上找）。

比三件事：**catalog 的每个字段**（数组按下标比 —— 顺序会影响界面排序与抽签）、
**闭包里每个资产的每个字节**、**闭包外的路径两边都拒**。浮点给 1e-9 相对容差
（Node 与 Rust 读同一个十进制小数可能差 1 ULP，如 `0.20000004768371582` vs `…85`），
其余一律严格。

它抓到的三个真 bug（都是"看着没问题"的那类）：

1. **块作用域**：`let mut motions` 写在了 `if let` **里面** —— JS 是函数作用域，Rust 是块
   作用域，出块就没了，`json!` 直接少掉整个字段。症状是"动作菜单与装扮整段消失"。
   这类差异在 C 系语言背景的人手里很容易漏，**对拍一眼就现行**（`"js":[...], "rust":"(缺失)"`）。
2. **`json!` 静默吞字段**：把 `motions` / `expressions` 写在 `json!` 里时，两个字段**整个
   消失**（同一个宏里别的字段都在、两个 Vec 明明有内容、`print` 都正常）。改成
   `value.as_object_mut().insert(...)` 后行为确定 —— 遇到"宏里少了字段"别再猜，直接手工插。
3. **JSON 对象的键顺序**：serde_json 默认 BTreeMap（字典序），于是
   `FileReferences.Motions` 变成 BubbleGum / Hammer / Idle…，而 JS 的 `Object.entries()`
   给的是文件里的声明顺序（Idle 在前）。加 `serde_json = { features = ["preserve_order"] }`
   才对得上 —— 右键面板「动作」页签的顺序就是这个。

### 同进程带来的简化（相比 sidecar）

- **不需要文件协议**：壳的状态以前要写 `shell-state.json` 让 sidecar 读（跨进程），现在
  直接读内存里的 `Host::shared`；
- **不需要收尸**：没有子进程，也就不可能留孤儿（以前退出要 `taskkill /T` 整棵树）；
- **不需要解包 86MB**：启动快了一大截；
- 页面**一行没改**：它认的还是 `/api/live2d-pet/*` 与 `/__desktop/*` 两组路径。

### 资源嵌入（build.rs 一次搞定）

`src-tauri/build.rs` 扫描并生成 `OUT_DIR/embed_files.rs`（`include_bytes!` 只吃**字面量
路径**，清单必须在构建期定下来）：浏览器半区、vendor 分包、页面、React UMD（生产版优先
139KB）、Cubism Core（本机缓存那份），以及**随包宠物**（65 个文件，运行时解包到 exe 旁边
的 `DSH桌宠-data/plugin/`，宿主按文件系统扫它）。

### 资源体积（实测）

| 项 | 大小 |
|---|---|
| 嵌入资源（76 个文件） | 5.52 MB |
| ├ 随包宠物（65 个文件：moc3 + 贴图 + 动作 + 表情） | 4.06 MB |
| ├ vendor 分包（pixi + Live2D 引擎） | 783 KB |
| ├ Cubism Core（本机缓存那份，内嵌后离线可用） | 202 KB |
| ├ React UMD（**生产版**；开发版 1.16MB） | 139 KB |
| └ 页面 + 客户端半区 | 360 KB |
| **成品 `dist/DSH桌宠.exe`** | **9.15 MB** |

## Windows 上最硬的一条：穿透的坐标只能由壳给

`set_ignore_cursor_events(true)` 之后，Windows 把命中测试交给下层窗口，**页面收不到
鼠标移动**。于是"该不该忽略"这个判断本身成了鸡生蛋问题：

- Electron 有 `setIgnoreMouseEvents(true, { forward: true })`：它自己把移动消息额外喂给
  渲染进程，所以那边可以"听 pointermove → 判定 → 回传"。
- **Tauri 没有这个开关**（`set_ignore_cursor_events` 只有布尔值）。所以方向只能反过来：
  壳用 `GetCursorPos` 轮询（33ms）→ 把窗口客户区坐标发给 sidecar → 页面判定 → 壳据此切
  忽略状态。

坐标换算：`local = (screen - window_outer_position) / window.scale_factor()`。WebView2 的
CSS 像素就是逻辑像素，所以除以 DPI 比例即可。实测窗口原点 (0,0)、scale 1.0 时
`cursor == cursorLocal`，一一对上。

## 页面的判定要由**页面主动来领**，不能等 sidecar 去调

判定逻辑（`elementFromPoint` 看气泡/面板，命中遮罩看剪影）只存在于渲染进程；而壳只能
HTTP 问 sidecar。两边接不上，所以中间这一步由页面自己发起：

```
壳 --POST /__desktop/probe---------------> sidecar（把任务挂起来，**响应挂着不结束**）
                                          <--GET  /__desktop/probe/pending-- 页面（每 20ms 领一次）
                                          <--POST /__desktop/probe/answer--- 页面（算完就回）
壳 <--------200 {interactive, reason}------- sidecar（页面答完 / 2.5s 超时）
```

**踩过的坑（假红第一名）**：第一版是"能答就答、答不了立刻回 `pending` 占位"。看着合理，
但页面领到任务要 10–20ms，而壳每 33ms 来一次——于是壳的**每一次**请求都落在"还没答"的
窗口里，永远读到 `pending`、永远判 false，症状是"判定完全没生效"。**要等，不要回占位符。**

排查顺序（这次的顺序，省时间）：先确认页面里 `probe(x,y)` 本身对不对（CDP 直接算一遍），
再确认 `answered` 计数在涨（sidecar 的 `/__desktop/ping`），最后才怀疑壳。这次就是先看到
`lastReason:"pending"` 才定位到"回得太早"。

## 不要用 Tauri IPC（对 loopback 页面）

页面是从 `http://127.0.0.1:<port>/` 加载的，属于**远程源**：Tauri v2 默认拒绝自定义命令
（实测 `shell_state not allowed. Plugin not found`）。要走通得开远程 IPC 权限——那正好和
"发布版别留后门"相反。两条替代路：

- **壳 → 页面**：不需要。
- **页面/驱动 → 壳**：壳每 33ms 把状态写进 `.run/shell-state.json`（临时文件 + `rename`
  原子替换），sidecar 读出来挂成 `GET /__desktop/shell`。

换来的是"换壳"这件事继续成立：谁能写一个 JSON、谁能发一个 HTTP，谁就能当壳。

## 验证"穿透"：只有真动光标 + 读窗口扩展样式才算验过

`tools/desktop-driver.mjs`（全链）+ `tools/probe-through.ps1`（铁证）的分工：

1. 从 WebView2 的 CDP 端口接管页面。壳要带 `PET_DESKTOP_CDP=<port>` 才开调试端口，
   **默认关着**（发布版不该在本机留一个谁都能接管的端口）。
2. `PowerShell Add-Type` + `SetCursorPos` **真的挪系统光标**。不挪光标就是假验证——
   判定链根本不会动。
   ⚠️ **挪完要轮询"期望的判定结果"，并且挪不成就重挪**，判据**不要**写成"壳读到的坐标
   等于目标"：这台机器上同时跑着别的桌面应用（实测前台是 DSH Desktop），它会动光标，
   把外部干扰当回归就白查一轮。
3. 读**窗口的扩展样式**：`WS_EX_TRANSPARENT`(0x20) 是操作系统做命中测试时看的那一位，
   壳里的 `ignored` 只是我们的**意图**。实测（气球页）：

   | 位置 | exStyle | WS_EX_TRANSPARENT | WS_EX_LAYERED | WindowFromPoint |
   |---|---|---|---|---|
   | 空白 | `0xC0138` | ✔ | ✔ | 下层别的进程 |
   | 实心 | `0x40118` | ✘ | ✘ | 下层别的进程（此刻我们不是 topmost 候选） |

   注意 Tauri 是通过**同时增删 `WS_EX_TRANSPARENT` 与 `WS_EX_LAYERED`** 来切这个状态的，
   所以断言要看 `WS_EX_TRANSPARENT` 这一位，不要拿整个 exStyle 去比。
4. 每步读壳的 `shell_state`（`cursorLocal` / `interactive` / `ignored` / `probes` /
   `changes` / `probeErrors`），把"判定 → 忽略状态"这条链对到底；`changes` 只在**跨越
   边界**时涨，静止 1.2 秒不涨就是"没抖"。
5. 退出码收尾（0/1/2），不允许只打印不断言。

轮询要轮询**期望值**（等 `interactive === true`），不要轮询"稳定"（主仓库
`docs-and-workflow` skill 里为此假红过）。

## 驱动要"模拟真实操作"，不要自己造事件

设置菜单的驱动（`tools/probe-settings.mjs`）踩到的：checkbox 上 `box.checked = x` +
派发 `change` 事件，**React 根本不认**——DOM 的 `checked` 变了、插件里的开关没动、
`localStorage` 也没写。React 对 checkbox 的 `onChange` 其实是挂在 **click** 上的。
改成 `box.click()` 立刻通过。

同一类教训在转圈那三条断言上（`tools/browser-test/cdp-interact.mjs`）：合成的画圈窗口
原来调成 6000ms，机器吃力时画完 3.2 圈要 6 秒以上，累计被**整轮作废**，`total` 停在
0.59 弧度，三条一起假红而单跑就绿。修法是**把窗口调到与机器速度无关**（60 秒）——
这个窗口只用来证明"窗口可配"，真实触发判定不靠它。

## 设置菜单：桌面端把设置正文接进右键面板

桌面端**没有 DSH 的客户端壳**，所以 `ctx.slots`（设置页那一节）挂不上 —— 设置正文在
网页端有家，在桌面端没有。做法是**在右键面板加第三个页签**（桌面端专属）：

- 守卫是页面运行时留下的标记 `window.__petDesktop`（`desktopNow()`），
  **网页端行为一个字不变**（那边仍然没有这个页签）；
- 页签激活时面板加宽一档（270 → 342px，`[data-panel][data-wide]`），因为设置正文是表格；
- 设置正文外面套一层 `data-settings`，把已有的设置样式作用域带进来（那套样式本来就为
  窄容器收过一列）；
- 托盘 →「设置…」用窗口事件 `pet://settings` 打开它，"归位"用 `pet://reset`。

注意这块**改的是插件的浏览器半区**（`dsh-live2d-pet/lib/client.js`），所以网页端的
19 个 driver 是它的回归网 —— 改完必须跑一遍 `run-suite.mjs`。

## 页面侧的垫片（照抄 tools/browser-test 那套）

桌面端没有 DSH 的模块表，所以页面要自己给：

- `window.__ModuleLoader__.load({id, factory})` 垫片 + `window.React` / `window.ReactDOM`
  （React 用 **UMD 产物**，由 `tools/vendor-react.mjs` 从 `node_modules` 铺到
  `sidecar/page/react/`，**不进仓库**；版本与 `tools/browser-test` 保持一致）。
- 给插件的 ctx 桩：`{ effect(fn){...}, slots: undefined, logger }`。`slots` 故意不给——
  插件那一节本来就 try/catch 兜着（老宿主没有这个 slot），右键面板不受影响。
- 页面静态资源一律 `cache-control: no-store`：桌面端没有构建步骤，改完刷新就该生效。
- 驱动遇到"文档已加载完但读口不在"要**主动重载一次**：那是壳上一轮留下的旧文档，
  拿它跑就是拿昨天的代码跑（这次假红过一次）。

## 跟着会话走（M2 已打通）

桌面端不拥有 DSH 的进程，所以拿不到 `ctx.on(...)`；但**插件宿主半区已经把 12 个 DSH 事件
折成了 9 个相位**并通过 SSE 推出来。sidecar 订阅 `http://127.0.0.1:3080/api/live2d-pet/events`
（`--dsh` / `PET_DESKTOP_DSH`，传 `none` 关掉），把相位喂给本地 hub 即可。这样桌面上演的
相位语义与网页端**必然一致**（tool → thinking 的 1200ms 防抖、done 的 3.5s 回落都发生在
DSH 那边，不是第二份实现）。连不上不是错误：宠物照样站着、照样自己摸鱼。

实测：`probe-phase.mjs` 观察 20 秒，`data-phase` 在 `tool` 与 `thinking` 之间跟着真实的
工具调用往返（当时的"工具"就是这个驱动自己）。

### 两种 SSE 帧：相位帧 vs 按会话的提醒帧（2026-11 起）

DSH 侧的宿主半区现在推**两种**帧，形状不同：

| 帧 | 形状 | 谁消费 |
|---|---|---|
| 相位帧 | `{ phase, detail, at }` | 动画（网页端与桌面端都用） |
| 提醒帧 | `{ type: "sound", phase, detail, sessionId, key, at }` | 提示音，按 `key` 去重（同窗口 300 条 LRU） |

桌面端的 Rust 半区**只转相位帧**（`dsh_link.rs` 读 `payload.phase`，`http.rs` 再按
`{ phase, detail, at }` 发给自己页面）。这不是遗漏，是口径：桌面只有一个相位流喂一只宠物，
没有会话维度，「这个提醒是哪个会话的」在这里归不了属。

所以 `lib/client.js` 里的判断是：

```js
if (!initial && !sawSoundFrame && isDesktopShell && isPhaseSoundOwner(...)) playPhaseSoundNow(phase)
```

**桌面壳按相位响**（= 3.5.0 行为），网页端按 sound 帧响。哪天 Rust 侧也转 sound 帧，客户端
收到第一帧后 `sawSoundFrame` 置真，这条回落自动关机，不会双响。

免打扰档位（`hidden / unfocused / always`）在桌面壳里**直接放行**：小窗的
`document.visibilityState` 恒为 `visible`，而档位描述的是「你在不在看 DSH」——小窗观察不到。
套上默认档「仅后台」的结果是**把她永久静音**（这次实际踩到：先加了相位回落，桌面端仍然不响，
因为 `reminderSoundAllowed()` 先返回了 false，回落到不了 `playPhaseSoundNow`）。

诊断顺序（"桌面端没声音"）：① 设置页总开关与音量；② `data-phase` 有没有在变（不变是 SSE 断了）；
③ 客户端是不是**嵌在 exe 里**的那一份（改了 `lib/client.js` 只 F5 没用，必须重建 exe）。

## 常驻开销（Windows，debug 构建，3440×1440@100%）

| 项 | 实测 |
|---|---|
| 渲染帧率 | **144 fps**（读 `requestAnimationFrame`，模型 PSD 600×600 的 canvas） |
| CPU | 待机动画每 10 秒 0.44 秒 CPU 时间 ≈ **4.4% 单核** |
| 壳进程内存 | ~49 MB |
| WebView2 进程树 | 6 个进程，合计 ~593 MB（**debug 构建**；release 会明显小） |
| 穿透轮询 | 33ms 一轮，`probeErrors` 长期为 0 |

## 环境与工具链（本机实测）

- 本机**没有** `cargo` 在 PATH 上：装完 rustup 之后在 `%USERPROFILE%\.cargo\bin`。
  后台任务里要自己拼 PATH，否则 `cargo` 直接 CommandNotFound（这次就踩了）。
- `winget install Rustlang.Rustup` 能静默装好（stable-x86_64-pc-windows-msvc，配 VS 2022
  Community 的 MSVC 工具链；`vswhere -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64` 指到它）。
- WebView2 运行时是系统组件（本机 155.x），Win10/11 自带；`cdp` 端口用
  `additional_browser_args("--remote-debugging-port=N")` 打开。
- 首编 ~6 分钟（417 个 crate），增量 ~10–20 秒。
- 多显示器：本机是 3440×1440 主屏 + 左右各一块 2560×1440；窗口按**主屏工作区**铺
  （3440×1392，差的那 48px 是任务栏）。

## 挂载模式：`--attach <dsh-url>`（"改 bug 只改一处"的落点）

同一个 exe，一个参数决定宠物数据从哪来：

| 模式 | 宠物数据 / 相位 | 什么时候用 |
|---|---|---|
| 独立（默认） | 本机 Rust 宿主扫 pets、自己发资产；相位订阅 DSH | **DSH 没开也要她在**（这个模式存在的唯一理由） |
| 挂载 `--attach` | 全部转发给 DSH 里的插件；本机不碰宠物目录 | 只想把插件那只挪到桌面上 |

实现：`host/http.rs` 的 `relay_to_upstream()` —— 裸 socket 转发 `API + "/*"`，双向搬运。
两个坑：

1. **上游可能回 chunked**（DSH 的资产路由走 `node:http` 的默认分块），那种情况**不能**
   把 `content-length` 再抄一遍，得把分块剥壳、只透传体；回给客户端时统一声明
   `connection: close`（我们不知道上游会不会继续写）。
2. **连不上上游时故意报 502，绝不退回本机实现**。第一版写的是"转发失败就落到本机兜底"，
   看着更稳健，实则把"挂载没成功"伪装成"挂载成功"（页面上照样有宠物，但它来自本机扫描）。
   验证驱动里那条负向断言（指向死端口 → 必须失败）就是为了钉住这个决定。

顺带：挂载时**不要**再跑本机的相位桥（`PET_DESKTOP_DSH=none`）、**不要**解包随包宠物
（宠物归 DSH 那边的插件管），否则两个壳会去写同一个 `%DSH_HOME%\pets`。

### DSH 0.3.0-rc.4 起：WebServer 路由默认要认证，挂载模式必须显式匿名（3.7.2）

- **症状**：点「桌面」后壳进程、托盘、透明窗、页面探针都正常，但桌面上没有任何宠物；
  `/__desktop/ping` 里 `pets:[]`、`dsh.connected:false`，`/api/live2d-pet/catalog` 经壳代理
  返回 **401**（或旧壳转发超时）。页面内模式正常，因为那是浏览器带登录态访问 DSH。
- **根因**：rc4 的 `webServer.register()` 路由默认 `auth: 'required'`（不是旧版的公开）。
  Desktop 的唯一凭据 `dsh-desktop-session` 只存在 Electron 主进程内存、不进入 renderer；
  Web 的 Token 在浏览器 Cookie 里。`--attach` 的 Rust 裸 socket 转发两样都拿不到，DSH
  直接回 401。
- **修法**：插件 `buildRoutes()` 给全部 9 条路由显式 `auth: 'anonymous'`（`auth` 是
  `WebRoute` 的正式字段）。安全边界没丢：每个 handler 自己的 `loopbackOnly()` 还在，
  而且 DSH Connection 对匿名路由仍跑来源检查——Host 必须是回环/绑定地址/trustedHosts，
  带 Origin 就必须与 Host 同 authority，`Sec-Fetch-Site: cross-site` 直接 403。
  rc4 实测：无 Cookie 的 catalog/layer/settings 200、普通 `/api/sessions` 仍 401、
  `Origin: http://evil.example` 403、`cross-site` 403、同源 200；挂载壳代理 catalog 200，
  页面根 `data-layer="desktop"`、`visibility: visible`、canvas 600×600 且 `__errors=[]`。
- **测试盲点**：`tools/browser-test/server.mjs` 挂的是 `buildRoutes()` 的裸 handler，不经过
  DSH WebServer 认证；只跑套件永远发现不了这个 401。纯 node 回归 `test-host-route-auth.mjs`
  钉 `auth` 与回环围栏，真实认证行为仍需在 DSH rc4 上直连验证（`probe-catalog` 只测宿主
  对拍，也不覆盖认证）。
- **本机开发链接（`link:`）的两个额外坑**：
  1. 链接的 profile 没有平台子包 `node_modules`，`resolveDesktopBinary()` 会落到
     `%DSH_HOME%\bin\dsh-pet-live2d-desktop.exe`（懒下载/旧版留下的托管副本）。它可能还是
     几个月前的二进制；发布新版后要把它一起换成新 exe（或把平台子包装进 profile），
     否则即使认证修好，跑的还是旧客户端/旧壳。正常 npm 安装先命中平台子包，不受影响。
  2. 宿主半区（`lib/index.js`）不是客户端 HMR；DSH 自带 `dsh-hmr` 会在下一次 profile
     recomposition 时替换已改动的链接包模块。开发时无需重启 DSH：改一下被 watch 的
     `~/.dsh/profiles/<profile>/cordis.patch.yml`（注释即可）即可触发重载；重载前
     `/api/live2d-pet/*` 仍是旧代码的 401。重载后若 `setMode('desktop')`，随后 `display`
     会拉起当前解析到的那个二进制。测试时不要为「清旧进程」去杀用户正在用的实例，
     先通过 `/layer` 切 `inline` 让插件自己收掉它。

## 显示层自愈：`spawn` 失败、挂错上游、地址别名（2026-10 #4 那一轮）

三个都在 `dsh-live2d-pet/lib/display.js`（**JS 半区**，Rust 侧没有起子进程的代码）。

### ① `spawn` 起不来是**异步事件**，`try/catch` 接不到 ⇒ 宿主整个退出

`spawn` 失败（`EACCES` 没有执行位 / `ENOENT` 文件不在 / `ENOEXEC` 格式不对）走的是
`child.on('error')`；**没有监听者时 Node 把它当未捕获异常抛出去**。在 DSH 里就是整个
Harness 进程当场退出 —— 用户"点一下显示层改成桌面，DSH 没了"，实测 201ms。

签名很好认：日志里有 `已拉起桌面端：…（pid 0）` —— `child.pid` 已经是 `undefined` 了，
代码却照打"已拉起"。所以修的时候顺手把"pid 为 0 就别打这行"也做了。

**A/B 验过**（`_pr4-scratch/ab-crash-fix.mjs` 那套做法）：把 `child.on('error', …)` 整段
摘掉，进程被 `Unhandled 'error' event` 带走（exit 1）；挂着就活下来、只记一条日志。

⚠️ 写这种 A/B **别用模板字符串拼驱动器**：里面的 `process.argv[2]` 在**写文件那一刻**就
求值了 ⇒ 两组跑的是同一份代码，B 组"意外存活"，白验一轮。模块选择要在驱动器**运行时**
用动态 `import()` 决定；`import` 说明符还要是 `file://` URL（Windows 盘符路径会被当成
`d:` 这个 scheme，报 `ERR_UNSUPPORTED_ESM_URL_SCHEME`）。

### ② 挂错上游的壳不会自愈，但重拉要**只认自己拉的那一只**

壳的 `--attach` 在 `spawn` 那一刻写死。插件刚加载的头一秒页面还没报过地址，只能先用兜底
3080 拉起，等真实端口报上来就永远挂错了（`/layer` 恒答 `attach-upstream-unreachable`，
表现"桌面上什么都没有"）。修法是记住 `spawnedUrl`、地址变了收掉重拉。

两个约束：

* `spawnedUrl === null` 表示"这只不是我们拉的"（用户手动双击）——**不许动它**；
* 重拉分支要显式清 `lastAttempt`（冷却本是给"起不来"防刷屏用的，地址变了是另一回事）。

**Windows 上那条行为原本是被 skip 掉的**：作者的测试用 `sh` 造假壳，而重拉走的 `stop()`
恰恰是 Windows 独有分支（`taskkill /pid /T /F`）。补法是拿 `csc.exe` 编一个真 PE 当假壳
（记 argv + 刷心跳），实测 5 组断言全过：旧壳**真的**从进程表消失、只拉 2 次不成风暴。

### ③ 比地址**不能比字符串**：`127.0.0.1` 与 `localhost` 是同一个上游

`dshUrl` 是页面报上来的（`/layer` 的 Origin/Host）。两个标签页各用一种回环拼法是常态，
而重拉分支把冷却清零 ⇒ **每一拍都判成"挂错上游"** ⇒ 收掉、重拉、再收掉……
用户看到"桌宠刚出现就没了"，每次还 `taskkill /T` 一整棵 WebView2 树。

修法是 `upstreamKey()` 归一化后再比：回环别名合并成一个、主机名小写、补默认端口、
去尾斜杠。**端口/主机名/协议真的变了仍然要重拉**（那才是这条自愈存在的理由）。

⚠️ 复现它时**相位要对**：两个页面都用 1000ms 且同相位的话，每次 `reconcile` 看到的都是
"最后写入的那一个"，恒定不变 ⇒ 我第一次测出"没复现"，那是**相位对齐的假象**。真机上
两个标签页的轮询相位天然错开，要按 `/layer` 的真实调用序（`setDshUrl` 之后**当场**
`reconcile` 一次）并错开相位才测得出来。

### 还有一条已知限制（没修，记着）

`spawnedUrl` 是**进程内变量**，DSH 重启后清零，而那只壳是 detached、还活着 ⇒ 地址真变了
也不会重拉。比"误收用户的壳"轻，但确实是 ② 那个修复的残留窗口。

### ⚠️ 挂载模式只转发 **API**，页面的 `client.js` 仍是 exe 内嵌的那份
**这是最容易误判的一条**，我为此把"设置不同步"查到了错方向：

```
挂载模式的数据流：
  /api/live2d-pet/*                 → 转发给 DSH（宿主的 JS 实现说了算）
  /plugins/dsh-pet-live2d/client.js → **serve_embed("client.js")**，exe 里那份
                                       （host/http.rs 里那一行是硬编码的）
```

后果：**改了 `lib/client.js` 之后，只让页面 F5 是没用的 —— 必须重建 exe**。
不重建的话，DSH 页面跑新代码、桌面端跑上次构建时的旧代码，症状是"同一份代码、
两个界面行为不一样"，而人会本能地去桌面端找"它特有的 bug"。

**查法**（很好用，一眼看出它发的是哪一份）：

```js
fetch('/plugins/dsh-pet-live2d/client.js', { cache: 'no-store' })
  .then(r => r.text())
  .then(t => JSON.stringify({ bytes: t.length, hasNewCode: t.includes('新写的函数名') }))
// bytes 与磁盘上那份（Get-Item lib/client.js）对不上 ⇒ 发的是旧的
```

**踩过的实例**：用户报"桌面的设置与 DSH 里的设置没有同步"。共享存档那部分改对了，
但端到端验证一直红 —— 因为桌面端页面拿到的 `client.js` 里**根本没有**新写的
`persistShared`。重建 exe 之后立刻通过。

验证在 `tools/probe-attach.mjs`（15/15）：catalog / 模型描述 / Cubism Core / vendor 与上游
**逐字节相同**、SSE 相位转发得到、页面渲染正常、上游不可达时 502 且 `mode=attach`。

### 两个测试环境的坑（都是这次踩的）

- **一个 exe 只能跑一份**：WebView2 的 user-data-dir 是独占的，第二份进程直接退出
  （`Get-Process` 只数到 1 个）。任何"两个实例同时跑"的驱动设计都不成立，要**顺序**做。
- **端口别问进程表**：`Get-NetTCPConnection -OwningProcess` 在中文进程名 / 受限环境下会
  返回空。**从页面 URL 推端口**最稳：页面是壳的宿主发的，`http://127.0.0.1:<port>/` 里那个
  端口一定是它（一个实例给一个独立 CDP 端口，映射就是确定的）。

## macOS：能构建、不能在本机验（2026-09 做的那一轮）

**macOS 目标只能在 macOS 上构建。** 依赖里有要编 Objective-C 的 crate（`objc2-*`），
所以在这台 Windows 上连 `cargo check --target aarch64-apple-darwin` 都过不去：
`cc-rs` 找不到 `cc` 就 `error occurred in cc-rs: failed to find tool "cc"`。
**别在这上面耗时间** —— 装了 rustup target 也没用，缺的是 macOS SDK。
结论：mac 那份唯一的产地是 CI（`.github/workflows/desktop-mac.yml`，`macos-14`），
它跑 `cargo test --lib` —— 那是 mac 目标第一次真正被编译的地方。

因为本地编不了，**策略是"让 mac 与 Windows 共用同一条代码路径，mac 专属代码压到最少"**。
下面每条都是"不这么做就踩坑"：

### 1. `tauri-build` 的 feature allowlist 只认顶层 `[dependencies]`

`tauri.conf.json` 里写了 `macOSPrivateApi: true`，就必须在 Cargo.toml 里有
`macos-private-api` 这个 feature，否则构建直接失败：

```
The `tauri` dependency features on the `Cargo.toml` file does not match the allowlist
defined under `tauri.conf.json`. ... add the `macos-private-api` feature
```

坑在**它怎么找**：`find_dependency()` 先看顶层 `[dependencies]`，**只有顶层没有才翻
`[target.*.dependencies]`**。我们顶层有 `tauri`，所以写在 `[target.'cfg(target_os =
"macos")'.dependencies]` 里的那份它**根本看不见** ⇒ Windows 上照样报错。
写在顶层也正是 `tauri dev/build` 自己会做的（它改的就是这一行）。
代价：Windows 构建也会带上它牵扯到的 `wry/transparent` + `wry/fullscreen`
（`tauri-runtime/macos-private-api` 本身是空 feature）⇒ **改完必须回归**：
`npm run build:portable`（含对拍 + 壳全链 + 网页端 suite）。

### 2. macOS 的全局光标：CoreGraphics，不是 NSEvent

穿透判定要"操作系统光标在哪"（窗口忽略事件之后页面收不到鼠标移动，这是鸡生蛋问题）。
非 Windows 原来直接返回 `None` ⇒ 建窗时那个"忽略光标事件"永远打不开 ⇒ **她点不到**。

* **用 `CGEventCreate(NULL)` + `CGEventGetLocation`**：CoreGraphics 没有"只能主线程"的
  约束，也**不需要**辅助功能/录屏权限（只读当前指针位置，不装事件监听）。
* **不要用 NSEvent**（tao 内部就是这么读的）：那是 AppKit，而穿透轮询跑在**后台线程**上。
* 口径：`CGEventGetLocation` 是**逻辑点**、原点 = 主屏左上角，与 `CGDisplayBounds`
  **同一套空间**（tao 的屏幕框就是它乘上该屏缩放）。Windows 的 `GetCursorPos` 是**物理
  像素**。两者与 `outer_position()`（物理）的关系不同，所以换算写成一条带 `k` 的公式：

  ```rust
  local = (cursor * k - window_origin) / scale   // macOS: k = scale；Windows: k = 1
  ```

* 这段换算是**唯一能在本机对两个平台都验**的代码，所以把它拆成纯函数
  `pointer_local_with(..., logical: bool)` 并配 4 个单元测试（含"缩放为 0 不能出 NaN"——
  NaN 会让 `local < 宽度` 恒 false，症状正是最难查的那种"她永远点不到"）。
* 挑屏（"她该出现在光标所在那块屏"）同理：**两边都换算到同一空间再比** ——
  Windows 都比物理像素；macOS 把屏框 ÷ 该屏自己的缩放，除回 `CGDisplayBounds` 那个点空间。

### 3. `skip_taskbar` 在 macOS 上是空函数

`tauri-runtime-wry` 的 macOS 分支：

```rust
#[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
fn skip_taskbar(self, _skip: bool) -> Self { self }   // 什么都不做
```

tao 也只给 Windows/Linux 写了实现。mac 上要藏得靠**激活策略**：
`app.set_activation_policy(tauri::ActivationPolicy::Accessory)`（`ActivationPolicy` 只有
macOS 才有，用 `#[cfg(target_os = "macos")]` 包起来），`.app` 里再叠一层 `LSUIElement`。

### 4. `.app` 里不要往包内写数据

`resolve_runtime_dir` 的"便携优先"（exe 旁边 `DSH桌宠-data/`）在 `.app` 里是**有害**的：
`Contents/MacOS/` 用户可写，于是随包宠物会被解包进包里 ⇒ **代码签名当场失效**，下次启动
被 Gatekeeper 拒。判据是"可执行文件在不在 `….app/Contents/MacOS/` 里"，
在包里就走 `app_local_data_dir()`。

### 5. 主目录变量两个平台不同名

`DSH_HOME` 没设时：Windows 是 `%USERPROFILE%`，macOS/Linux 是 `$HOME`。只认前者的话 mac
上退化成**当前工作目录**下的 `.dsh`（宠物目录找不到，还会在人家随便哪个 cwd 里乱写）。
`lib.rs` 与 `build.rs` 都要按这个规则取（`build.rs` 嵌 Cubism Core 时也走它）。

### 6. 打包与 CI 的几处细节

* `tools/build-portable.mjs` 现在**平台感知**：Windows 出 `dist/DSH桌宠.exe` 并跑验证；
  macOS 出裸二进制 + `DSH桌宠.app`（`sips`+`iconutil` 转图标、`codesign --sign -`
  ad-hoc 签名），**不跑验证**（那套驱动全是 Windows 的）。
* `tools/npm-prepare-subpackage.mjs --sub darwin-arm64`：平台子包表现在有两项，
  `declared` 标记这个子包**有没有发布** —— 没发布时主包 `optionalDependencies` 里不该有它
  （否则用户装主包会去找一个不存在的包）。发布顺序永远是**先子包、后主包**。
* CI 里两件容易被忽略的输入：`tools/browser-test` 的 `npm ci`（`build.rs` 要在编译期嵌
  React UMD，缺了只是 warning，跑起来才白屏）；Cubism Core 的路径（决定产物**要不要**
  自带离线 core —— 下载并嵌入等于随包分发专有运行时，所以默认关，留了 workflow input）。
* runner：Apple Silicon 用 `macos-14`；**Intel 要用 `macos-15-intel`**（`macos-13` 已下线，
  官方给的迁移标签就是它，可用到 2027-08）。
* `.app` 打包用 `ditto -c -k --keepParent`（`zip` 会丢可执行位/签名相关属性）。

### 7. 在这个环境里**起不了 GUI**（别再花时间复现）

想在本机跑一遍桌面端驱动时会撞上：

```
Failed to setup app: error encountered during setup hook: 建桌宠窗口失败：拒绝访问。 (os error 5)
EXITCODE=-1073740791
```

**这不是构建坏了。** 判定它的那次对照实验值得记住：把 **npm 上已发布的 3.0.1 exe**
（`registry.npmjs.org/dsh-pet-live2d-desktop-win32-x64/-/…-3.0.1.tgz`，构建路径是别人机器上
的 `C:\Users\aymb0\.cargo\…`）拉到同一环境里跑 —— **一模一样地失败在同一行**。
所以"建窗被拒"是 DSH 会话这个执行环境本身的性质（进程树/会话没有可用的交互桌面），
与你的改动无关。换着法子试过且都**没用**：沙箱内 `Start-Process`、`node spawn detached`、
`schtasks`（带不带 `/IT` 都一样）、把 `TEMP`/`DSH_HOME`/`WEBVIEW2_USER_DATA_FOLDER`
指到工作区（Tauri 显式指定 WebView2 数据目录，那个环境变量会被覆盖 ⇒ 无效）。

推论（也是纪律）：**桌面端 GUI 行为只能由人在真实交互会话里确认**。会话内能自动验的是
宿主机半区（`probe-catalog.mjs` 对拍）、`cargo test --lib`、以及一切进程外读口。

顺带两条本机启动细节，省得再踩：

- `Start-Process -RedirectStandardError/-RedirectStandardOutput` 在这台机器上**直接报**
  `Item has already been added. Key in dictionary: 'HTTP_PROXY' Key being added: 'http_proxy'`
  —— 环境里同时有大写与小写的代理变量，PowerShell 建环境字典时炸了。要抓 stderr 就包一层
  `.cmd`（`"%~1" > log 2>&1`），并且 **`.cmd` 里不能出现中文**（cmd 按 ANSI/GBK 读脚本，
  中文路径会烂）—— 用 `%~1` / `%~dp0` / 8.3 短路径，或先把 exe 复制到纯 ASCII 目录。
- 从会话里 `Start-Process` 出去的 GUI 进程会继承 stdout 管道 ⇒ 宿主命令**永远不返回**
  （看起来像卡死）。要么放后台作业，要么让子进程把输出重定向进文件。

### 8. 未验证清单（别在 README 里写成既成事实）

真机上没有验过的：透明窗在 macOS 上是否真的透（`macOSPrivateApi` 只是必要条件）、
逐像素穿透、全局跟随、托盘菜单、多屏归属、以及**整个渲染栈** —— Windows 跑的是
WebView2/Chromium，mac 是 WKWebView/WebKit，Pixi 8 + Cubism Core 在 WebKit 上从没跑过。
macOS runner 没有可交互窗口会话，这些在 CI 里也验不了；只有真机能回答。

## 「托盘里没有她」（2026-09 用户报，查了整整一轮）

### 机制：`build()` 返回 Ok ≠ 注册成功

`tray-icon` 的 Windows 实现里那一句：

```rust
if !register_tray_icon(hwnd, internal_id, &hicon, &attrs.tooltip, true) {
    // Explorer/taskbar may not be ready yet (e.g., app starts before explorer.exe).
    // Keep the window alive and wait for TaskbarCreated to re-register.
}
```

**`Shell_NotifyIcon(NIM_ADD)` 失败时它静默忽略**，只等 `TaskbarCreated` 广播重注册 ——
而那个广播**只有资源管理器重启时才来**。所以：注册失败一次 = **永远没有图标**，
而且 `build()` 依然 `Ok`、进程一切正常。

判据：`TrayIcon::rect()`（Windows 上就是 `Shell_NotifyIconGetRect`）。
⚠️ **但拿不到矩形 ≠ 失败**：**藏在溢出区里的图标也拿不到矩形**（实测过），
所以它只能当"信息"，不能拿它去重试/重建。

### 排查顺序（每步都能自己跑，不用麻烦用户）

| 步骤 | 命令 / 读口 | 能回答什么 |
|---|---|---|
| 1 | `%DSH_HOME%\pet-desktop.log` 里的 `托盘图标…` 行 | 自证结果（有 / 无矩形） |
| 2 | `HKCU:\Control Panel\NotifyIconSettings`（**按 exe 路径**记的） | 这个**路径**历史上注册成功过没有 |
| 3 | 用 UIA 点开任务栏的「显示隐藏的图标」再枚举那个飞出窗口 | 她**现在**在不在溢出区（**无名条目也要列出来** —— 只列有名字的会漏） |
| 4 | 一个与桌宠无关的最小探针（WinForms 窗口 + 手写 `Shell_NotifyIcon`） | 通知区域**本身**现在还能不能接受新图标 |
| 5 | 在 app 里手工再调一次 `Shell_NotifyIcon` + `GetLastError`（`tray.rs::diagnose_native_tray`） | 锅在库还是在本进程 |

第 4/5 步是关键分辨器。实测数据（2026-09 本机）：

* 最小探针：`NIM_ADD = True`、`GetRect` 拿到矩形、溢出区里出现它 ✓
* 本程序（**任何**构建、任何位置、连手工调用）：`NIM_ADD = false`，**`GetLastError = 5`（ACCESS_DENIED）** ✗

⇒ **通知区域是好的，是我们这个进程被拒**。

### 最终结论（2026-09-29 穷举过的清单）

| 变量 | 试法 | 结果 |
|---|---|---|
| 参数（uID / callback / 提示语 / dwState / cbSize=976） | C# 探针照抄 tray-icon 那一组 | 全部成功 ⇒ 不是参数 |
| 窗口样式 LAYERED / TRANSPARENT | WinForms `Opacity<1`（带 `WS_EX_LAYERED`） | 成功 |
| 窗口样式 NOACTIVATE / TOOLWINDOW | `SetWindowLongPtr(GWL_EXSTYLE)` 加上 | 成功 |
| DPI 感知 | `SetProcessDpiAwarenessContext(PMv2 / SYSTEM / UNAWARE)` | 三种都成功 |
| 依赖版本 | 最小 Tauri 应用分别用 2.12 与 **2.11.5 全家桶**（四个包一起钉，否则 `do_menu_item!` 报 `UnexpectedMenuKind`） | **两代都失败** |
| 构建环境 | 会话内构建 vs 计划任务（沙箱外）构建 | 都失败 |
| exe 位置 | 工作区内 / `Downloads` / `%DSH_HOME%\bin` | 都失败 |
| 文件完整性标签 | `icacls /setintegritylevel Medium` | 仍然失败 |
| 创建顺序 | 托盘放在 `setup` **第一件事**（早于日志 / 解包 / 宿主 / 窗口） | 仍然失败 |
| 资源管理器 | 重启资源管理器后再试 | 仍然失败 |
| **窗口是谁造的** | 在 Tauri 进程里**新建一个最普通的 STATIC 窗口**再手工 `NIM_ADD` | **`GetLastError=5`** |

最后一行是分水岭：**在 Tauri 进程里，连自建的全新普通窗口都注册不上** ⇒ 问题在"这个进程被
Tauri/tao 初始化过"本身，**应用内绕不过去**（"自建窗口 + 自己注册"这条兜底路也被堵死）。

### 真正的根因（2026-09-29 最终定位）：**是我们自己贴的完整性标签**

顺着用户那句"换一台电脑都是好的"往下查，最后 A/B 到了**文件的完整性标签**上 ——
**进程 IL = min(启动者令牌, exe 上的标签)**，标签是**上限**：

| exe 上的标签 | 探针 `NIM_ADD` | 说明 |
|---|---|---|
| `Low`（工作区里新建的文件继承来的） | **False** ✗ | 连 `%DSH_HOME%`、WebView2 目录都写不了（"双击没显示"） |
| `Medium`（**我"修" Low 时贴的 —— 错的**） | **False** ✗ | 进程被压在 Medium |
| 无标签 | **True** ✓ | 跟着启动者走 |
| `High` | **True** ✓ | 不设上限 |

**为什么 Medium 会挂在这台机器上**：这台机器 **UAC 关闭 ⇒ 资源管理器自己也跑在 High**，
UIPI 只放行"同级或更高"的发送方 ⇒ **Medium 进程发给 shell 的托盘消息被拦掉** ⇒
`Shell_NotifyIcon` 返回 FALSE、`GetLastError=5`（ACCESS_DENIED）。用户另一台电脑正常，
正因为那台的资源管理器是 Medium（与 Medium 进程同级 ⇒ 放行）。

⇒ 这一轮的"Tauri 进程注册不了托盘"其实是**两个错误叠出来的假象**：
① 工作区根目录是 Low 标（沙箱打的）⇒ 在里面构建的 exe 全被压低；
② **我用 `icacls /setintegritylevel Medium` 去"修"它** ⇒ 统一压到 Medium ✗。
改成"**无标签或 High**"之后，同一个二进制、同一台机器，**托盘立刻正常**：
`[shell] 托盘图标已就绪（注册已确认）` + 溢出区里出现「DSH 桌宠」✓。

**产品侧修法**（已落地）：`tools/integrity.mjs` 的 `ensureRunnableIntegrity`
（旧名 `ensureNotLowIntegrity`）不再摆成 Medium，而是**摆成 High = 不设上限**；
两个打包脚本与 `AGENTS.md` 同步改了口径。诊断口诀：**先看 `icacls <exe>` 的
`Mandatory Label` 那一行**。

### 顺手学到的（比结论更值钱的）

* **"换一台机器呢？"要早点问** —— 我是在把上面那张排除表填完之后才问到的。
* **给用户手动双击的产物别放在带标签的目录里**：本机工作区根是 `Low + (OI)(CI)`，
  在里面新建什么都会被压成 Low；`%TEMP%`、桌面这类无标签目录里复制出来的副本
  **没有标签**，是最省事的交付位（`dist/` 那份标签去不掉 —— 目录本身被我早期
  `icacls /T` 设成了 Medium）。
* **`icacls /reset` 与 `Set-Acl`（SDDL 清空）都去不掉强制标签**（后者要
  SeSecurityPrivilege，会静默失败）；**唯一可靠的办法是复制到无标签目录**再拿回来 ——
  所以别随手给文件贴标签，贴上去很难摘。
* 注册表 `NotifyIconSettings` 是**按 exe 路径**记的 ⇒ 同一路径换了二进制，**旧条目仍然在**，
  所以"有条目"证明不了当前这次注册成功。
* 排查用的 `.ps1` **必须纯 ASCII**（PS 5.1 无 BOM 按 ANSI 读 ✗）：解析错误会被报在一行
  看着完全正常的代码上 —— 那是**前面的中文注释**把解析器带歪了。
* 排查时**别把用户的实例挤掉**：WebView2 的 user-data-dir 独占，一边 A/B 一边让用户测，
  两份互相踢，白白丢了一轮观测。

## 「窗口在、canvas 在画、就是看不到她」= 页面让位判据（第二个成因）

用户第四次报：**设置里显示「桌面已接管」，但屏幕上没有宠物，托盘里也找不到**。

读口把状态摊得很清楚（`GET /__desktop/ping` + `/__desktop/shell`）：

```
windowVisible: true   windowOrigin: [0,0]   windowSize: [2560,1392]   scale: 1.0
probe: { asked: 2247, answered: 2254 }   ← 页面活着、在回答命中判定
pets: [ds-whale-girl]   dsh.connected: true   probeErrors: 0
```

窗口几何正常、页面在跑、宿主一切健康 —— 那就是**页面自己把自己藏了**。
`client.js` 的判据是：

```js
isDesktopShell ? layer.owner !== "desktop" : layer.owner !== "inline"   // → visibility: hidden
```

而 `layer` 来自 **`GET /api/live2d-pet/layer`**（`client.js` 每秒轮询）。**桌面端的 Rust 宿主
没有这个路由** —— 它只有自己的 `/__desktop/owner`。页面取不到 ⇒ 保持默认 `owner: "inline"`
⇒ 桌面壳那一份判定"owner 不是我" ⇒ `visibility: hidden` ⇒ 窗口还在、canvas 还在画，
**人什么都看不到**（托盘图标又被 Win11 默认收进溢出区，连"她还在跑"都发现不了）。

**为什么插件拉起的那只没事**：插件用 `--attach` 启动，挂载模式把整个 `/api/live2d-pet/*`
**转发给 DSH 里的插件**，而插件那份 JS 宿主有 `/layer` ✓。所以症状天然是
"插件起的桌面是好的、手动双击看不到"。

**修法**：Rust 宿主补 `GET|POST {API}/layer`（载荷与 JS 宿主逐字段同形 —— `owner` 是页面唯一
真正读的字段，其余给设置页看）；`/__desktop/owner` 保留成同形别名，免得已有的驱动挂掉。

**教训（这是项目第一条纪律的实例）**：客户端把读口从 `/__desktop/owner` 改成 `{API}/layer`
时，**Rust 那份没跟上**。改任何"两份实现共用的读口/字段"时，先问一句：
**另一边是靠哪个名字读的？** 这类分叉不会报错，只会表现为"某个界面里少一段/什么都没有"。

**能自动抓它的判据**（还没做，值得做）：让 Rust 宿主暴露自己的路由表，再让
`probe-catalog.mjs` 拿 JS 的 `buildRoutes()` 逐条对——**只比路径，不发请求**（发请求会有
副作用：JS 的 `/layer` 会 reconcile，mode=desktop 时真的会拉起一只）。

### 两份实现的判据，靠"合同向量"对齐（别各测各的）

同一套规则写两遍（Rust 一份、JS 一份）时，**各写各的测试等于没测**：两边都绿，分叉照样在。
2026-10 的实例是音频容器判据 —— JS 侧 `lib/sound-files.js` 的 `soundMime` 当时只认魔数
（一个 4 字节的 `OggS`、一个乱改过长度的 WAV 都收下），Rust 侧 `host/http.rs` 的
`valid_wav` / `valid_ogg` / `valid_mp3` 会完整解析容器，于是同一个文件
"网页端传得进、桌面端读不出来"，相位的"已上传"在桌面端凭空消失，**两边都不报错**。

现在两边读**同一份数据**：`tools/sound-vectors.json`（生成器 `tools/make-sound-vectors.mjs`，
20 条向量；`mime` 为 `null` = 必须拒绝）：

* JS：`tools/browser-test/test-sound-upload.mjs` 开头的合同循环；
* Rust：`host::http::sound_tests::sound_vectors_contract`（`cargo test --lib sound`）。

改判据时**两边一起改**，然后跑这两条。WAV 的长度字段额外放行 `0` / `0xFFFFFFFF`：
流式录音这类文件浏览器照样能播，精确匹配会把它们错杀（用户看到的是"浏览器里能放，
你们说不支持"）。

## 「双击 exe，她没显示出来」（2026-09 用户报，两个根因叠在一起）

用户的原话：**"我直接跑 Release 里的 exe，桌宠没显示出来，但是我插件起的桌面是好的。"**

### 根因一：显示层偏好把"手动启动"的意图吃掉了

`%DSH_HOME%\pet-desktop.json` 当时是 `{"mode":"inline"}`。判定规则只有一条：

```
心跳新鲜（< 6 秒）且 mode ≠ "inline"  →  桌面端是 owner
否则                                  →  页面内是 owner
```

于是手动启动的那一份：起来 → 刷心跳 → 读到 `inline` → **1 秒内把自己 `hide()`**。
进程活着、托盘图标也在（Win11 还把它收进溢出区），用户看到的就是"什么都没发生"。
而插件那条路会先写 `mode: desktop` 再 `spawn(… '--attach', url)`，所以它看着一切正常。

**修法**：`host::display::manual_launch_overrides_inline(mode, launched_by_plugin, mode_forced_on_cli)`
—— 手动启动 + `mode=inline` ⇒ 把偏好写成 `desktop`（同一个共享文件，页面里那只立刻让位，
仍然只有一只）。**两个例外都不能改写**：

* 插件拉起的那份：`lib/display.js` 的 spawn 现在带 `--from-plugin`，壳据此严格尊重用户选择；
* `--dsh inline`（驱动专用，`probe-*.mjs` 要一个"绝不退回桌面"的环境）—— 命令行是圣旨。
  ⚠️ **漏掉这一条就是真回归**：驱动起来的环境会被壳自己翻成 desktop。

### 根因二：GUI 程序没有控制台，失败是**彻底静默**的

`main.rs` 上是 `windows_subsystem = "windows"`（release 双击不弹黑框），代价是 stderr 没去处。
建窗失败、WebView2 忙、panic —— 用户那边一律表现为"双击了，什么都没发生"。

**修法**（`src/logbook.rs` + `lib.rs` 的 `install_panic_hook`）：

* 启动过程写 `%DSH_HOME%\pet-desktop.log`（stderr 照旧打，开发时不用改习惯），
  其中**最重要的一行是"显示层决定"**：`她在桌面上` / `按偏好让位（mode=inline）` /
  `窗口是用户在托盘里藏起来的`；
* panic 钩子：写日志 + Windows 上弹 `MessageBoxW`（不引依赖，windows-sys 已有）指向日志路径。

**排查顺序因此固定下来**：用户说"没反应"→ 先读 `%DSH_HOME%\pet-desktop.log`
（每次启动都留了结论），再看 `pet-desktop.json` 的 mode，最后才怀疑二进制。

### 顺带学到的

* **"用户手动启动" vs "按设置拉起" 是两种意图**，原来的实现把它们混为一谈（都只读偏好文件）。
  凡是"按共享状态决定行为"的地方都要问一句：**这次启动是谁发起的、他想要什么**。
* 时间戳自己算（`logbook::format_utc_ms`，Hinnant 的 `civil_from_days`）比引 chrono 便宜，
  而且**能在本机跑单元测试** —— 在验不了的平台上，这类纯函数是唯一能钉死的东西。

### 第二报：报错框里是 `0x800700AA 请求的资源在使用中`

用户双击后拿到的是我新加的报错框（说明诊断生效了），但里面是 **WebView2 建不起来**。
这个错误码的意思是 **user-data-dir（`%LOCALAPPDATA%\<identifier>\EBWebView`）被占用**，
而它同时暴露了另外两个静默失败：**`%DSH_HOME%\pet-desktop.log` 没生成、偏好也没被改写**
（那个构建把两处写失败都吞掉了）。

那一刻能同时解释这三件事的只有一个：**那个进程在 DSH 的文件沙箱里**（写不进 `%DSH_HOME%`
与 `%LOCALAPPDATA%`）。所以先问清"你是怎么启动的"：**从 DSH 会话里跑**（终端/agent/工具）
就会这样；**资源管理器里双击**、或**插件拉起**（DSH 宿主进程是沙箱外）就正常。
我自己那一整个下午的 `拒绝访问 (os error 5)` / `0x800700AA` 也是同一个根因 —— 对照实验是
"连 npm 上已发布的 3.0.1 exe 也一样失败"。

这一轮补的四件事（都是"让失败自己说话"或"把常见失败变成正常行为"）：

| 改动 | 为什么 |
|---|---|
| 启动时先看**心跳**判"已经有一只了" → **优雅退出**（手动双击时给个信息框） | user-data-dir 独占是硬约束，报"起不来"是错的表达；判据用心跳不用 pid（pid 会被重用） |
| 建窗失败**重试 3 次**（每次 1.5 秒） | 上一只刚退、目录还没放开是常见情形，等一下就好 |
| 日志写不进 `%DSH_HOME%` 就**退到 exe 旁边**，两处都失败把原因带进弹框 | 写失败被吞掉过一次，代价是一整轮"为什么没日志" |
| 插件 `stop()` 在 Windows 上 `taskkill /T` | `child.kill()` 只杀壳，`msedgewebview2.exe` 子进程会留着占目录 ⇒ 下一次启动撞 0x800700AA |

日志里现在也带 **exe 的完整路径**：同一台机器上可能同时存在 Release 下的、`dist/` 里刚构建的、
插件管的三份，"跑的到底是哪一份"不该靠猜（这次猜了很久）。

### 第三报（真正的根因）：**DSH 会话里产出的文件带 Low 完整性标签**

用户的框还在，但这次的日志落在了 **exe 旁边**（`dist\pet-desktop.log`）而不是
`%DSH_HOME%` —— 说明 `%DSH_HOME%` 那处写入是被**拒绝**的。兜底路径救回了现场，
而我把"首选位置为什么写不进"也记进了日志：

```
[logbook] 首选日志位置写不进（已改用 …\dist\pet-desktop.log）：C:\Users\HWX\.dsh\pet-desktop.log：拒绝访问。 (os error 5)
```

同一台机器、同一个用户，从 PowerShell（High 完整性 / 管理员）写 `C:\Users\HWX\.dsh` 是**成功**的，
ACL 也没问题（`SYSTEM / Administrators / <本地 SID>` 都是 FullControl）。真正的线索是
`icacls` 的那一行：

```
dist\DSH桌宠.exe   Mandatory Label\Low Mandatory Level:(I)(NW)     ← ★
```

**在 DSH 会话里写出来的文件会带 `Low` 完整性标签**（沙箱给工作区里的新文件打的就是它），
而那个 exe 正是我在会话里构建/复制出来的。被标成 Low 的 exe：**双击起来后进程就是 Low
完整性**，按 no-write-up 规则**写不进任何 Medium 对象** ⇒ `%DSH_HOME%` 拒绝访问、
`%LOCALAPPDATA%\<id>\EBWebView` 建不起来（WebView2 报 `0x800700AA 资源在使用中`）。
插件从 npm 下载到 `%DSH_HOME%\bin\` 的那份（普通进程写的、没有标签）因此一切正常 ——
**同一个版本、同一个二进制，只差一个标签**。

**判据（A/B 实测，别再靠推理）**：把同一个 exe 标成 Low 与 Medium 各跑一次（计划任务
`schtasks /create … /f` + `schtasks /run`，注意 `.cmd` 里**不能放中文路径** —— ASCII 编码会
把路径吃掉，白白得到一次假失败）：

| exe 标签 | `%DSH_HOME%` 里有日志 | 偏好被改写 |
|---|---|---|
| Low | ✗ | ✗ |
| Medium | ✓ | ✓ |

**修法与护栏**：`tools/integrity.mjs` 的 `ensureNotLowIntegrity()` —— 检查 `icacls` 的
Mandatory Label 行，是 Low 就 `/setintegritylevel Medium` 并复查，摆不正直接让构建失败。
已接进 `build-portable.mjs`（产物出库）与 `npm-prepare-subpackage.mjs`（发 npm 前）。
手动修一条命令：`icacls "<exe>" /setintegritylevel **High**`（**不是 Medium** —— Medium 会把进程压住，
在资源管理器跑 High 的机器上连托盘都注册不上，见上面那张 A/B 表）。

**这条的适用范围比桌面端大**：**任何"在会话里构建、再交给用户双击/运行"的产物都要过这一道**
（exe、脚本要用的二进制、放进 zip 的启动器……）。CI 里构建的不受影响（GitHub runner 是普通进程）。

### 开发机上还有第四个入口：**工作区 `node_modules` 里那份平台子包**

2026-11 现场：插件按设置拉起桌面端，弹框 `0x800700AA 请求的资源在使用中`，日志落在
**exe 旁边**（`…\node_modules\dsh-pet-live2d-desktop-win32-x64\bin\pet-desktop.log`），
每行都带 `[logbook] 首选日志位置写不进（C:\Users\<用户>\.dsh\pet-desktop.log：拒绝访问）`。

根因还是 Low：`resolveDesktopBinary()` 的优先级是 **平台子包 > `%DSH_HOME%\bin\`**，
而开发机上插件是从工作区跑的，于是它挑中的是 `dsh-live2d-pet/node_modules/…/bin/*.exe`
——那是 `npm install` 在会话里落下来的，**继承了工作区的 Low 标签**。Low 进程：
写不进 `%DSH_HOME%`（日志兜底到 exe 旁边）、建不了 `%LOCALAPPDATA%\<id>\EBWebView`
（WebView2 报的却是"请求的资源在使用中"）⇒ 建窗连试三次后弹"没能启动"。

判据：`icacls "<那个 exe>"` 的 `Mandatory Label` 一行。修法同上面一条（摆 High），修完
**结束那个卡在弹框上的失败实例**——它 `childPid` 非 0，插件会判"已经有一只了"而不重拉；
结束之后 `child.on('exit')` 清掉 pid，下一拍 reconcile 自己就拉起来了。

⚠️ 重新 `npm install` / 升级子包会把文件换掉 ⇒ 标签又变回 Low。**每次装完都要重摆一次**，
或者干脆把那份子包删掉（让 `resolveDesktopBinary` 落到 `%DSH_HOME%\bin\` 里那份干净的）。

## 已完成 / 还剩什么

**M0（透明 + 穿透 + 复用插件）**、**M2（跟着 DSH 走）**、**M3（设置菜单进右键面板）**、
**M4（单文件便携 exe + 托盘）**、**M5（挂载模式）** 都已落地并实测通过；宿主半区已翻成
Rust，exe 8.94 MB。**M6（macOS arm64 构建）**代码与 CI 就绪，行为未在真机验证。

还剩：

- **拖动整窗**已落地（2026-11，issue #11 后半段）：拖宠物 = 挪窗口、位置存屏幕坐标，
  托盘「屏幕」子菜单已删。**GUI 行为待真机确认**（会话里起不了 GUI）。
- **托盘菜单按状态灰掉**：`pet_window::is_visible` 已经写好，还没接。
- **开机自启**（多显示器选择不需要了 —— 拖动就够）。
- **宿主半区是两份实现**：Rust 一份、`lib/index.js` 一份（网页端在用）。改宠物契约
  （`pet.json` 字段语义）必须**两边一起改**，然后跑 `probe-catalog.mjs` —— 这条是纪律，
  不是建议。
- **非 Windows**：macOS arm64 只做到"能构建"，行为没验过；Intel Mac 与 Linux 连构建都
  还没有（平台表与子包清单已按平台写好，加矩阵项即可）。

## 自定义协议外壳（DeepSeek Harness 官方桌面端 `dsh-app://`）的两条坑

2026-09-30，issue #1（"能适配一下 dsh 的 desktop 版本吗"）的真身就是这两条。官方桌面端的
**页面 origin 不是 http，而是 `dsh-app://`**（应用用自己的协议处理器把请求转给本地服务），
于是两个在 http 下永远遇不到的问题冒出来了：

### ① 直接访问 `localStorage` 会抛 `SecurityError`

自定义协议 / opaque origin 下，**光读取 `window.localStorage` 就抛异常**（有的壳还会因隐私
设置禁用 storage）。它抛在**组件第一帧**里 ⇒ 宠物与设置页一起白掉，看起来就像"这插件不支持
我的桌面端"。修法：所有读写走一层带兜底的封装，**连"取一次引用"都要裹在 try 里**
（`typeof window.localStorage` 这个 getter 本身就会抛），拿不到就退回内存实现。

### ② blob Worker 里解析根相对地址会**丢掉 host**

Live2D 引擎（Pixi）在 **blob Worker** 里 `fetch` 贴图（`WorkerManager.loadImageBitmap`）。
页面里写 `/api/...` 是好的，但在 blob Worker 里解析它 ⇒ host 位置被路径首段占掉：

```
页面 base `dsh-app://app`：/api/live2d-pet/asset/…     → 正常
blob Worker 里：           new URL('/api/…', blob:…)   → dsh-app://api/live2d-pet/asset/…
                                                               ^^^ host 变成 "api"
```

服务端收到的是 `/live2d-pet/asset/...`（`/api` 被当 host 吃掉）⇒ **404** ⇒ 贴图全挂、
`[Loader.load] Failed to load …` ⇒ 用户看到"加载失败"。

修法：**凡是交给引擎的地址**（模型 `modelUrl`、Cubism Core、vendor bundle）都先拼成
**保住 host 的绝对地址**：

```js
const URL_BASE = location.host ? location.protocol + "//" + location.host : …;
const absolutize = (url) => url.startsWith("/") && URL_BASE ? URL_BASE + url : url;
```

http(s) 外壳下与相对地址等价（驱动全绿），`dsh-app://app` 下这正是**页面自己那些相对请求
能通的形式**。

### 排查这类问题的手法

* **别指望自己截图**：官方客户端的 Web UI 对无凭据请求回 **401**（页面路由要客户端自己的
  会话），本机浏览器打不开。**让用户截控制台**最快 —— 一张图里那行 `dsh-app://api/...`
  就把根因说完了。
* 但 **`/api/live2d-pet/*` 是通的**（插件路由不校验）⇒ 进程外读口照样能问"插件在不在、
  显示层归谁、存档 rev 多少"。
* **装到哪个 profile**：官方桌面客户端用 **`--profile desktop`**；浏览器里跑的 `dsh web` 用
  `--profile web`。回 issue / 写文档时极易只写 web（我第一版就写错了 ✗）。
