# 教训记录（append-only）

按时间追加，只增不改，记录已踩过的坑与避免办法。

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
