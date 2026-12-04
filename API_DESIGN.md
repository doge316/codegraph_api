# 接口设计与实现

## 业务函数

| 方法 | 输入 | 输出与职责 |
| --- | --- | --- |
| `initialize(options)` | 可选语言范围：字符串、数组或 null | 新仓库建库，返回 SDK 的 IndexResult 或 SyncResult，并创建符号缓存 |
| `sync()` | 无 | 按原语言范围更新，返回 SDK 的 SyncResult，并刷新符号缓存 |
| `getCallees(key)` | `{ name, filePath, startLine }` | 返回 `{ entry, functions, decorators, instantiates, references, edges }`，仅包含直接关系 |
| `getContent(input)` | 同上，或 `{ kind: 'file', filePath }` | 返回 `{ node, filePath, source, spans }`，spans 为各片段的真实文件与起止行 |
| `getAllFunctions()` | 无 | 返回函数和方法的 NodeKey 数组，复用 SDK 语法结构及来源证据附 testIdentity |
| `getLocation(key)` | `{ name, filePath, startLine }` | 返回 `{ key, filePath, container, containers, fixture? }`，containers 为由内到外的完整容器链 |
| `getDependencies(level, input)` | class: `NodeKey`；file: `FileSelector` | 返回 `{ entry, dependencies }`，按目标去重的直接 class/file 依赖 |
| `getFileImports(filePath)` | 仓库内文件相对路径 | 返回 `{ filePath, imports }`，包含完整语句范围、原文、绑定与来源分类 |
| `getFileSymbols(filePath)` | 仓库内文件相对路径 | 返回 `{ filePath, symbols, topLevelBlocks }`；符号来自 SDK 索引，声明头及顶层块来自同一 SDK 的语法树 |

所有方法返回 Promise。`getAllFunctions`、`getCallees`、`getLocation` 的符号返回值使用三元 key（同名同文件同行冲突附 symbolId）；调用边仍保留 SDK 原生结构，边的 source/target 仍为内部节点 ID。`getContent` 返回原生节点，完整文件没有对应 file 节点时，`node` 可以为 null。

## HTTP 调用层

接口文档由 `@elysia/openapi` 自动生成：`GET /doc` 提供 Scalar 交互页面，`GET /doc/json` 提供 OpenAPI JSON。请求结构来自路由的 Elysia Schema，字段包含中文说明及示例；路由 `detail` 补充中文功能说明、分组和状态码。`src/openapi.js` 集中定义文档信息及 SDK 响应结构，通过 OpenAPI 元数据展示，不改变业务响应校验或返回内容。SDK 节点和索引结果允许额外字段，保留原生返回结构。

通过 `npm start` 在 Node.js 24 上启动 Elysia 与 `@elysia/node` 适配器。默认监听 `127.0.0.1:3000`，可配置 `HOST` 和 `PORT`。服务启动不传仓库路径；保留现有 JS 导出。

| POST 路径 | JSON 请求体 |
| --- | --- |
| `/initialize` | `{ projectRoot, options?: { language } }` |
| `/sync` | `{ projectRoot }` |
| `/getAllFunctions` | `{ projectRoot }` |
| `/getCallees` | `{ projectRoot, key }` |
| `/getContent` | `{ projectRoot, input }` |
| `/getLocation` | `{ projectRoot, key }` |
| `/getDependencies` | `{ projectRoot, level, input }` |
| `/getFileImports` | `{ projectRoot, filePath }` |
| `/getFileSymbols` | `{ projectRoot, filePath }` |

请求使用 `Content-Type: application/json`。`projectRoot` 必须是服务所在机器上的现有仓库绝对路径。`key` 是三元 key，`input` 是三元 key 或文件选择器。初始化支持省略 options，语言参数沿用现有业务规则。

`RepositoryManager.getRepository(projectRoot)` 校验路径、执行 `realpath()`，以真实路径为 Map key 获取或创建实例。所有路由使用同一管理对象，同一仓库复用实例和内存缓存；已有仓库可直接查询，重启服务后首次查询从持久缓存恢复，不要求再调用 initialize。不增加操作队列，使用方安排更新与查询分开进行。

HTTP `200` 直接返回业务结果的 JSON。错误统一为 `{ error: { code, message } }`，参数或 JSON 无效返回 `400`，资源不存在返回 `404`，仓库未初始化、已初始化或节点歧义返回 `409`，目标文件的 SDK grammar 不可用返回 `501`（`SDK_CAPABILITY_REQUIRED`），其他内部错误返回 `500`。歧义附带 `error.candidates`；建库错误存在原始结果时附带 `error.result`。SDK 当前没有为已初始化/未初始化提供错误码，HTTP 层根据固定 SDK 版本的对应错误消息映射，业务模块不变。

新增代码职责：`server.js` 负责启动与退出，`http-api.js` 负责路由、参数及错误转换，`repository-manager.js` 负责实例复用。HTTP 层没有增加数据库表、节点查询方法或缓存格式，也不负责上传代码文件。

## 查询能力边界

查询接口要求目录已初始化，读取当前索引，不触发初始化、同步或测试执行。源码变动后先同步。只使用 CodeGraph SDK 和文件读取，不引入语言解析或框架收集依赖。

详细说明见 [查询能力边界说明](./ANALYSIS_BOUNDARIES.md)。测试身份、隐式 fixture、对象传参、跨文件完整类型和外部导入分类不属于基础查询接口的保证范围。

## 初始化与更新流程

`initialize()` 只用于尚未建立数据库的目标仓库。通过 `CodeGraph.init(root, { index: false })` 建库，保存语言策略到目标仓库 `.codegraph/repository-api.json`。不限制语言时执行 `cg.indexAll()`；限制语言时发现指定语言文件，执行原生 `cg.sync({ paths })`。全量建库返回失败时抛错，原始结果保存在 `error.result`。

`sync()` 读取保存的语言策略。无限制时使用 `cg.sync()`；有限制时合并当前语言文件与数据库已有文件路径，识别新增、修改和删除。查询不会自动同步源码。

两个流程完成索引操作后，复用当前 SDK 连接依次刷新符号缓存和全量构建依赖图；任一步抛错时两份缓存均失效。原生 SyncResult 的 `failedFilePaths` 仍需调用者检查；缓存反映数据库当前状态。

## 符号缓存

- 内部 `loadSymbolNodes(cg)` 分别获取 function、method、class、struct、interface、variable、constant、type_alias 完整节点，不复用或扩大 `getAllFunctions()` 的含义。
- 持久化位置：目标仓库 `.codegraph/nodes-cache.json`，结构为 `{ version: 1, nodes: [...] }`。
- 写入过程：先写 `.codegraph/nodes-cache.json.tmp`，完成后重命名替换正式文件，再使用新内存索引。正常替换不先删除正式文件。
- 内存 Map 的 key 是 `JSON.stringify([name, normalizedFilePath, startLine])`，value 为原生节点数组，保留同 key 的全部候选。
- 新实例首次符号查询读取 JSON；缓存缺失、损坏、结构无效或版本不兼容时，从现有数据库重建，不要求重新初始化。
- 更新开始清空当前实例内存；更新或缓存刷新抛错时使磁盘缓存失效，错误继续向上传播。下次查询按数据库现状重建。

缓存保存符号元数据。key 匹配不访问数据库；后续调用/依赖关系读取预构建依赖图，源码查询仍使用 SDK。多次并发的首次查询共用一次缓存加载。不支持同一仓库并发更新与查询，也不自动刷新其他实例已有内存缓存；更新后其他实例应重新创建。不要混用外部 CLI/SDK 更新数据库；本模块不检测外部更新或进程突然中断后留下的旧缓存。

## 依赖图

`src/dependency-graph.js` 通过 SDK NODE_KINDS / getNodesByKind 读取所有节点种类，通过 getOutgoingEdgesFrom 批量读取 contains、calls、extends、implements、instantiates、imports。contains 用于确定最近所属类型；多个包含父节点时沿用 SDK getAncestors 按源 ID 排序取第一条的行为，循环包含关系防环终止。没有额外的 C++ 类外归属推断或 C# partial 合并。

持久格式为 `{ version: 1, nodes, edges, classDependencies, fileDependencies }`，nodes 保存 ID、种类及三元 key 所需字段；edges 保存 SDK 原生边。聚合项为 `{ source, target, edgeIndices }`，保留关系依据。函数调用直接由 calls 边建立邻接表，class/file 表在初始化和同步时提前聚合。去重、排除自身及直接依赖范围保持接口约定；目标结果确定排序。dangling calls 仍保留原始边，不生成不存在的目标 key。

`src/dependency-cache.js` 将图写入 `.codegraph/dependencies-cache.json.tmp`，重命名替换正式图后安装内存图。查询首次加载持久图，缺失、JSON 损坏、结构无效或版本不兼容时用当前 SDK 索引重建；并发首次查询复用一个加载任务。IO 权限等错误直接传播。构建/替换失败清理临时文件并失效旧图；仓库更新失败同时失效符号缓存。

查询仍通过 withGraph 打开并关闭只读连接，校验已建库状态；缓存就绪后，这两个接口不再调用 SDK 节点关系查询。既有禁止同仓库并发更新/查询、其他实例需重建、外部更新及进程中断缓存不自动检测的限制同时适用于依赖图。

## 内部匹配与查询

`findNode(key)` 仅供内部使用，用户不必单独调用。名称精确匹配，路径必须相对仓库根目录，统一分隔符并归一化 `./`，拒绝绝对路径及越界路径。起始行必须为正整数，与 SDK 的 1 起始行号一致。

1. 没有匹配：抛 `NODE_NOT_FOUND`。
2. 一个匹配：返回索引中的完整节点，后续使用其 `id`。
3. 多个匹配：抛 `AMBIGUOUS_NODE`，`error.candidates` 提供候选完整节点，不自动选第一个。

`getCallees(key)` 匹配后校验节点是 function 或 method。从依赖图 calls 邻接表读取原始调用边；直接目标按 ID 去重并排除入口，自递归的边仍保留。entry 和 functions 中的节点投影为三元 key，edges 保留原生边。只返回图中已解析的直接调用，不递归查询间接调用。

`getContent(key)` 匹配后校验节点属于上述八类符号。函数、方法及其他语言类型仍用 `await cg.getCode(node.id)` 获取单节点源码。C++ / C# 类型由 `src/class-content.js` 在每次查询时遍历全局索引：C++ 收集完整类型作用域匹配的类外方法，包含嵌套类型的方法；优先沿包含关系，缺失时以限定名及已解析 imports 的文件可见性消歧。C# 核对源码声明中的 partial、完整限定名、泛型数量和外层类型，再按最近 csproj 项目范围关联；没有项目文件时以仓库为范围，多项目无法区分时返回 AMBIGUOUS_NODE。不执行 MSBuild。

各片段使用 SDK getCode 读取，再根据行列范围裁剪、去重并以空行连接；C++ 类声明优先、实现按路径和行列排序，C# 部分按路径和行列排序。node 和 filePath 保留输入命中节点，source 可以跨文件；不生成可直接编译的完整单元，不补造 SDK 未索引的成员。关联缓存仅在当前调用内使用。完整文件选择器绕过符号匹配，通过文件系统读取 UTF-8 内容，并查询可选的 file 节点；原有路径边界检查保留。源码拼接不使用依赖图，其他接口的图查询逻辑见对应章节。

`getAllFunctions()` 仍合并 function 和 method，按文件、起始行、ID 排序后投影为三元 key，不负责初始化缓存。

`getLocation(key)` 复用 `findNode(key)` 并校验节点为 function 或 method。文件直接取 `node.filePath`；通过 `cg.getAncestors(node.id)` 按从近到远的顺序查找首个 class、struct 或 interface，作为 `container`。返回 `{ key, filePath, container }`，key 和非空 container 均为三元 key，不增加名称索引或变更缓存格式。嵌套类选择最近的所属类型，方法内的嵌套函数沿祖先关系查找所属类型。未找到 SDK 所属类型且节点为 C++ method 时，调用与 getContent 共用的类归属解析器，结合限定名、using namespace 和头文件可见性查找类声明；多个候选抛 AMBIGUOUS_NODE 并返回候选节点。仍未找到时 container 为 null，包括文件级函数和解析未覆盖的情况；不据此推断源码中一定没有所属类。类归属解析不修改 SDK 包含关系或依赖图，其他不存在和歧义错误沿用现有 key 查询规则。

`getDependencies(level, input)` 只返回 `{ entry, dependencies }`，dependencies 按目标去重，不返回边种类或数量。class 层输入必须唯一匹配 class、struct 或 interface，读取预构建的类依赖邻接表；建图时按 SDK contains 关系将符号端点映射到自身或最近所属类型，聚合 `calls`、`extends`、`implements`、`instantiates`、`references`、`decorates`，排除同类型依赖。file 层要求仓库内存在的文件选择器，读取预构建的文件依赖邻接表；建图时按 `filePath` 聚合 `imports` 及上述符号关系，排除同文件关系。class 目标为 NodeKey，file 目标为 FileSelector。只返回直接关系，不计算传递依赖；关系缺失时结果为空数组。

无效输入或类型不适用抛 `INVALID_SELECTOR`；源码不可用抛 `SOURCE_NOT_FOUND`。SDK 和文件系统错误直接传播。

## 使用示例

```javascript
import { createRepository } from './src/index.js';

const repository = createRepository('/absolute/path/to/repository');
await repository.initialize({ language: 'python' }); // 仅新仓库执行一次

// 名称、路径和行号按实际源码填写，不需要先获取节点 ID。
const key = { name: 'entry', filePath: 'service.py', startLine: 4 };
const calls = await repository.getCallees(key);
const content = await repository.getContent(key);
const location = await repository.getLocation(key);
const classContent = await repository.getContent({
    name: 'Worker', filePath: 'service.py', startLine: 7
});
const fileContent = await repository.getContent({ kind: 'file', filePath: 'service.py' });
const functions = await repository.getAllFunctions();

// 返回项已经是 key，可以直接用于查询。
if (functions.length > 0) {
    await repository.getContent(functions[0]);
}

// 源码修改后同步，随后使用新的起始行查询。
await repository.sync();
```

装饰器查询：`getCallees` 增加 `decorators: NodeKey[]`，单独返回入口的装饰器函数或类型。`edges` 包含 calls 和 decorates，functions 保持原有语义。依赖图缓存增加 decoratorRelationsVersion 标记，旧缓存从现有索引重建；SDK 索引本身仍需在升级补丁后重新初始化。

`getCallees(key)` 的 `instantiates: NodeKey[]` 返回入口直接实例化的已索引类型（去重排序），`edges` 同时保留 SDK 原生 instantiates 边。`functions` 仍仅含函数/方法，且不递归展开实例化类型的构造函数、成员或基类。字段可为空；SDK 未解析的实例化不补猜。已有依赖图缓存本就收录 instantiates，重启服务即可使用，不需要重建索引。

## 本轮新增契约

符号 key 通常为三元组；仅同名、同文件、同行冲突时增加可选 `symbolId`，调用方必须透传，不能仅凭函数名查询。节点缓存使用 `sourceBindings` 标记，依赖缓存以 `semanticRelationsVersion: 4` 标记新增语义关系，旧缓存自动重建。

新增 POST `/getTypeContext`（请求 `{ projectRoot, key }`），以及同名 JS 方法。以 SDK getTypeHierarchy/getChildren/getOutgoingEdgesFrom/getNodesByIds 提供类型成员、类体初始化关系及向上基类；过滤 SDK 层级图中向下的子类。动态 Python 基类绑定作为独立证据，不伪造 extends。getContent 可读取变量、常量、类型别名，并可为 GoogleTest 宏节点提供 testIdentity。详见 contracts.d.ts / OpenAPI。


问题5、6补充：`getDependencies('class', key)` 现将 Python 未解析基类名称所引用的可确认变量定义加入 `dependencies`，并用可选 `bindings: [{ key, reference }]` 标注来源。条件分支的多处定义分别返回，不猜哪个分支会执行，不伪造 class 或 extends。依赖目标因此可以是 variable/constant/type_alias，可直接 getContent；文件依赖亦包含跨文件绑定。旧依赖缓存自动重建。

`getAllFunctions()` 的 GoogleTest 项现直接包含 `testIdentity: { framework, role: "case", macro, suite, name, displayName }`，例如 `PublicSlapLikeTest.Works`；`name` 继续保持 SDK 符号名以保证 key 可回查。普通函数不增加该字段。使用者可直接显示 testIdentity.displayName，无须读取宏源码。


SDK 来源解析接入：Python 基类绑定依赖由 SDK 的 references 边提供，metadata.pythonRelation 为 base-binding；工具只投影节点及引用证据，不自行读取或解析导入源码。需要本批 SDK 累计补丁和新建索引，旧工具依赖快照会自动重建。

## 上游能力补充实现

- `sdk-syntax.js` 是 SDK 1.6.2 的局部语法适配层，使用平台包内已有 grammar、导入解析和解析上下文。查询按文件复用语法树，并及时释放；不复制 SDK 解析器，不另建全库源码扫描和调用图。
- `getContent` 保留原 key 与原生 node，普通符号的 source/spans 和文件符号的 startLine/endLine 包含 Python 装饰器、Rust 外部属性、C++模板头。输入 key.startLine 仍是原索引位置，不能用扩展后的声明起点替换 key。跨文件类型的 spans 继续按拼接顺序返回。
- `getLocation` 组合 SDK 祖先和 C++类外所属类型；namespace 没有独立索引节点时，用局部语法范围补充。GoogleTest fixture 按可见性及作用域筛选，歧义报错。
- `getAllFunctions` 与内容查询共用测试身份解析，按语法标记及导入来源确认框架，保留 fixture 自定义 name。pytest 默认文件/类收集约定与 unittest 继承证据分开判断。
- `getFileImports` 按完整语句提取绑定，保留重复导入的位置，复用 SDK 模块解析与 imports 边。无法证实 project/external 时返回 unresolved，不能把相对路径或未知包直接认定为已解析。
- `getFileSymbols` 枚举 SDK 已有符号并返回成员容器，补全完整声明范围；Python 等语言返回实际顶层语句块和 definedNames。输出消歧覆盖全部 SDK 节点种类，不扩大内容读取白名单。
- SDK 仅补充初始化字段来源与 Python property 调用语义。接入原解析出口，复用已有缓存、导入、类型及增量失效机制；提取版本升至 29，已有项目需重建索引后验收。
- 本次 SDK 改动见 [SDK补充修改记录](./问题汇总/SDK修改/SDK补充修改记录.md)。新增跨平台累计补丁替换旧补丁，安装方式仍见 patches/README.md。
