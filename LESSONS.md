# 教训记录（append-only）

按时间追加，只增不改，记录已踩过的坑与避免办法。

## 2026-12-01 · 「等空闲再动手」在持续写入下等价于永不动作

- **现象**：内存盘跑测试时涨到 97%，测试直接 `ENOSPC`；守护日志里从头到尾只有
  「CRITICAL 但仍有写入活动，等空闲再排水」，一次都没真排水。另一条更隐蔽：
  真的排水时，正在跑的测试开始报 `FileNotFoundError`（94 次写里 60 次）。
- **根因**：两个保护措施各自都「合理」，合起来互相抵消。①`IDLE_MINS=1` + 持续
  写入 ⇒ 永远不会被判为空闲；②排水是「整盘一级条目全搬」，把正在写的目录也搬走，
  进程手里的 fd 还能写，新 `open()` 全部落空。而且 `WARN_PCT` 被插件同步成 100
  （为了不让守护抢先于插件阈值动手），于是唯一的触发点只剩 CRIT，且它还要等空闲。
- **排查手法**：不要在生产卷上试。用 `hdiutil attach -nomount ram://<sectors>` +
  `diskutil eraseDisk` 起一块 96MB 一次性卷，把真实 `tmpguard.sh` 用自定义
  `TMPGUARD_CONF` 指过去（`MNT`/`VOL_SIZE`/`INTERVAL` 全在 conf 里），再用一个
  每 0.2s 写 2MB 的 Python 写入器压它——「写入方第几个文件拿到 ENOSPC」「排水时
  写入方吃到几次 ENOENT」都是可数的硬指标，比读代码可信。
- **规矩**：清理动作只能按**年龄**选候选（陈旧 = 没人动），不能按「有没有人在写」
  决定动不动——后者在自动化场景里等于永不动作。搬运前必须确认目标条目里没有
  新鲜写入（深看一眼子项），因为「正在跑的测试」恰恰是顶层 mtime 很旧、子文件很新。
  另外，任何「保护性等待」都要有一个「实在等不到」的出口：本轮没有可搬内容时，
  要打出 `no-stale` 这类原因码，否则用户看到的是「满了，什么都没发生」。

## 2026-11-29 · 新增路由后先同步 routes 测试的数量断言

- **现象**：memdisk 路由合入后 `routes.test.js` 仍断言 3 条，基线 `npm test` 直接红；
  再加手动清理路由时，同样的计数断言又需要从 4 改到 5。
- **根因**：routes 测试把「注册了几条」写成字面量，新增路由的人只改了源码。
- **规矩**：加路由时同时更新 `routes.test.js` 的数量、路径列表与 disposer 计数；
  用 `registerRoutes` 的同一份常量列表断言，别只依赖总数。

## 2026-11-29 · Cordis 服务属性必须声明 inject，否则会被 try/catch 吞成「服务不存在」

- **现象**：插件配置页显示「运行状态 · 状态接口不可用：HTTP 404」；`curl /dsh-tmpguard/state` 确为 404。
- **根因**：`index.js` 没有 `export const inject`，`ctx.webServer` 访问抛 `cannot get property "webServer" without inject`；`resolveServer()` 的 `try/catch` 把它当成没有该服务，三条路由静默不注册。
- **排查手法**：先对比「已知路由」与「随机路径」的 HTTP 状态码。修复后已知路由返回 401（存在但需鉴权）、随机路径仍 404，这是接口已注册的可靠证据，不必拿到凭据也能验证。
- **规矩**：在 Cordis 插件里读任何 `ctx.<service>` 属性前，先在入口 `inject` 数组里声明；可选服务用 `ctx.get(name)`（无 inject 要求）或 `ctx.inject([...], fn)` 延迟挂载，不要只靠属性访问加 try/catch。

## 2026-11-29 · “loaded without registering”先怀疑经典脚本的全局词法冲突，不是模块 id 写错

- **现象**：`client-modules: could not load "@local/dsh-tmpguard": … loaded without
  registering "@local/dsh-tmpguard" via __ModuleLoader__.load`。包名、`dsh.client`、
  `exports["./client"]`、产物里的 `id: PACKAGE_NAME` 全对。
- **根因**：client.js 是 classic script，顶层 `const PACKAGE_NAME` 等 9 个名字与先加载的
  `dsh-yazi` 重名 → 编译期 `SyntaxError: Identifier 'PACKAGE_NAME' has already been
  declared` → 整份脚本被丢弃，`__ModuleLoader__.load` 一行都没跑。Host 分不清「脚本没
  注册」和「脚本根本没执行」，所以提示文字会把人引向包名。
- **排查手法**：空白页里先 `addScriptTag` 加载可疑的邻居产物，再加载自己的产物，
  `pageerror` 会直接给出重名标识符；离线版用 `node:vm` 在同一个 context 里依次
  `runInContext`，同样会抛。两种方式都不需要登录 Web GUI。
- **规矩**：手写浏览器半必须在构建时整份包进函数作用域；「隔壁插件也这么写」不是安全
  依据——它同样是全局污染源，先加载的那个赢，后加载的整份消失。另外改完
  `src/client/*` 记得跑 `npm run build`：Host 服务的是 `client.js` 产物，忘了构建时
  磁盘上的源码再新也不起作用（`npm test` 里的 `--check` 会抓住）。

## 2026-11-29 · 本地 bundle 改名要连同数据目录与 launchd 一起迁

- **现象**：代码里改完 `PLUGIN_ID`/`PACKAGE_NAME` 只是第一步。旧安装其实由三处独立
  状态支撑：profile patch 里残留的行、`$DSH_HOME/plugins/<旧数据目录>/` 下的守护脚本
  与 conf、以及 launchd plist 里指向旧数据目录的绝对路径。只改源码不迁这三处，守护
  会继续往旧目录写日志，插件按新 `DATA_DIR_NAME` 找 `guardScript` 却找不到。
- **做法**：先停守护（`launchctl print` 确认真的停了，`launchctl list` 可能有缓存），
  整目录 `mv` 到新名，再改 active 脚本/conf/plist 中的硬编码路径，`bash -n` 校验后
  `launchctl bootstrap` 重启；旧 profile 行没有 bundle 兜底时只能直接删那一段 YAML，
  然后用 `install_bundle` 重新链接新包。
- **教训**：本地 bundle 的可加载条件是「包名 = patch row `name` = node_modules 软链名
  = Client 模块 id」四者相等。本仓库 `package.json` 原本已是无作用域名，而 internals
  还是 `@local/dsh-tmpguard`，若只改一半就会导致 `could not load` 或配置页取不到行。

## 2026-11-29 · volatile 配置每轮变化时要重整检测器，别重建它

- **现象**：激增检测器的 `deltaMb` / `cooldown` / `enabled` 都是 volatile 字段，
  用户在配置页改值后要立即生效；但若每轮 `new createSurgeDetector(...)`，上一次
  的内存盘基线与冷却时间戳会一起丢失，导致「永远处于首次采样」或「冷却失效」。
- **做法**：给检测器加 `configure()`，只更新三个配置值，保留 `baseline` 与
  `lastFiredAt`；tick 里每轮现读 volatile 后调 `configure()`。
- **教训**：凡是「带内部状态的组件 + volatile 配置」，要区分「配置变更」与
  「状态重置」——重建实例是最省事但也最容易抹掉历史的做法。
## 2026-11-29 · 跨平台探测要分开"平台对"和"工具在"

把 `process.platform === 'linux'` 当成"可用"会在没装 mount/umount 的环境里崩；把
"有 findmnt"当成清点前提是错的——Linux 内核在 `/proc/mounts` 的选项里就写了
`size=<n>k`，findmnt 只是增强。探测函数只检查必需命令（mount/umount），缺失时给
`supported=false` + 人话原因，不抛；可选命令缺失只记提示。

## 2026-11-29 · Windows 的 imdisk -l 退出码会骗人

驱动没加载时 `imdisk -l` 把 "driver is not loaded" 写 stderr 却仍返回 0；只看退出码
会误判成"有盘"。同样，`imdisk -l` 不输出卷标，必须再查 `Get-Volume` 的
FileSystemLabel 才能认出格式化时打了 `DSHTmp` 卷标的盘。探测同时读 stderr，清点
同时查卷标，两者都不能只靠一个来源。

## 2026-11-29 · 测试里先分清"工具输出字段"和"驱动映射字段"

写 Linux 解析测试时把 `mountPoint` 写成了 `mount`，红测失败不是实现错而是测试字段名
写错。跨平台对接时先用真实输出跑一遍解析，再断言字段，避免把测试自身的 bug 当成
实现问题去改正确代码。

## 2026-12-01 · 校验失败时别禁用正在输入的控件

- **现象**：配置页创建内存盘，删掉默认容量 2000 想输 500，刚敲下一个 `5` 就再也
  打不动任何键，退格也无效，只能离开页面重来。
- **根因**：`disabled: createState.running === true || !sizeValid` 同时挂在输入框和
  按钮上。`5` 低于 `minMb=64` → 重渲染时输入框自己被禁用 → `onChange` 再也不触发。
  「非法」在这里两种情况混在一起：真输错，或者只是没输完——而删字重写时后者是常态。
- **排查手法**：浏览器半的片段按构建顺序拼进同一个作用域，覆盖 copy.js 顶部那两个
  `let React` / `let h` 句柄，用一个槽位数组撑住 `useState`，就能在 Node 里直接调用
  `MemdiskSection` 并模拟连续输入，逐帧断言 `input.props.disabled`。不用起 GUI，也不用
  往仓库里装 react。注意 `new Function` 的函数体只看得到全局：测试里的常量得当参数
  递进去；渲染器重置游标但不能清槽位，否则草稿会被自己抹掉。
- **规矩**：客户端校验只约束提交那一侧——按钮 disabled、一行说明原因、输入框
  `aria-invalid` + 描边；正在编辑的控件永远保持可编辑，只有请求真正进行中才禁用。
  空草稿不报红（那是用户正在删字），也不要悄悄把非法值夹到边界。

## 2026-12-01 · 新增 volatile 字段要同步扩 readConfigValue 投影，否则「显示弹回」会被当成「保存失败」

- **现象**：用户报「Warn about sudden growth 的改动无法保存」。profile patch 里
  `injectOnSurge: true` 明明写进去了，运行时激增注入也生效，但配置页重开后开关永远显示关。
- **根因**：`src/client/util.js` 的 `readConfigValue` 是手写的字段白名单投影；加 surge
  开关时只改了 `components.js` 的读取（`config.injectOnSurge`），没扩投影，返回
  `undefined` → 受控 checkbox 永远画成关。写是真的写成功了，坏的只是回读。
- **漏检原因**：`test/client.test.js` 用源码 grep 断言 `field: 'injectOnSurge'` 存在，
  从没运行回读路径；`client-form.test.js` 甚至没导出 `readConfigValue`。
- **规矩**：配置页每加一个可编辑字段，必须三处同改——`config.js` schema、
  `readConfigValue` 投影、`client-form.test.js` 的运行断言（普通值、`{ get() }`
  volatile 引用、缺失默认各测一次）。别用「源码里有这个字符串」代替行为测试。

## 2026-12-01 · 侧栏座位要先问「Workspaces 上方还是下方」，纯展示别注册成面板行

- **现象**：需求是「在 Workspaces 区块**下面**加一行 {卷名} 已占用 {百分比}，
  接近实时，不用可点」。我选了 `sidebar.panellist`（+ 同 id `.trailing` + `main`），
  用户当场指出「不是 Workspaces 上面，是下面」。
- **根因**：`sidebar.panellist` 渲染在 `sidebar.workspaces` **之前**（`scrollArea`
  里先 `panelList` 再 `regionArea`），而且每行都是按钮：点了要 `selectPanel(id)`，
  所以必须配同 id 的 `main` 面板，否则布局抛错。需求要的是「下方 + 不可点」，
  两个特征都相反。正确座位是 `sidebar.footer.action`：它在 `footArea` 里，排在
  `sidebar.workspaces` 之后、`sidebar.settings` 之前，是普通容器，天然不可点。
- **漏检原因**：只看了「哪个槽位能放东西」，没把「渲染顺序」和「是否可交互」当成
  选槽位的硬条件；`sidebar.footer.action` 的注释写的是"beside Settings"，容易读成
  "和 Settings 同一行/在其下方"，实际是 `footArea` 里 Settings 之上的独立一行。
- **规矩**：选侧栏槽位先定两件事——(1) 相对 `sidebar.workspaces` 在上还是在下；
  (2) 要不要可点。要「下方 + 纯展示」就用 `sidebar.footer.action` 注册一个 `<div>`
  （`role="status"`，无 onClick/href/tabIndex），别碰 `sidebar.panellist`。
  动态值由插件组件自拉自渲染（slot 不轮询）；轻量用量走独立 `statfs` 路由，
  不要复用重的 `buildState`。测试里要有一条**反向**断言钉死座位，防止下次又漂回去。
