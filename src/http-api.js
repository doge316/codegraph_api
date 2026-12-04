import { Elysia, t } from 'elysia';
import { node } from '@elysia/node';
import { openapi } from '@elysia/openapi';
import codegraph from '@colbymchenry/codegraph';
import { normalizeLanguages } from './language-scope.js';
import { RepositoryManager } from './repository-manager.js';
import { apiDocumentation, routeDocumentation, resultSchema } from './openapi.js';

const projectRoot = t.String({ minLength: 1, description: '服务所在机器上的仓库绝对路径', examples: ['/absolute/path/to/repository'] });
const nodeKey = t.Object({
    name: t.String({ minLength: 1, description: '索引中的符号名称', examples: ['run'] }),
    filePath: t.String({ minLength: 1, description: '相对于仓库根目录的文件路径', examples: ['src/worker.py'] }),
    symbolId: t.Optional(t.String({ minLength: 1, description: '仅在名称、文件和行号无法区分时返回的消歧标识' })),
    startLine: t.Integer({ minimum: 1, description: '索引中的符号起始行号，从 1 开始', examples: [8] })
});
const rootBody = t.Object({ projectRoot });
const keyBody = t.Object({ projectRoot, key: nodeKey });
const fileBody = t.Object({ projectRoot, filePath: t.String({ minLength: 1, description: '仓库内文件的相对路径', examples: ['src/worker.py'] }) });
const fileSelector = t.Object({ kind: t.Literal('file'), filePath: t.String({ minLength: 1, description: '仓库内文件的相对路径', examples: ['src/worker.py'] }) });

function errorResponse(code, error) {
    if (code === 'VALIDATION' || code === 'PARSE') {
        return { status: 400, body: { error: {
            code: 'INVALID_SELECTOR',
            message: code === 'PARSE' ? 'Request body must be valid JSON.' : 'Request body does not match the API schema.'
        } } };
    }
    let status = 500;
    let errorCode = error.code || 'INTERNAL_ERROR';
    if (code === 'NOT_FOUND') {
        status = 404;
        errorCode = 'ROUTE_NOT_FOUND';
    } else if (errorCode === 'INVALID_SELECTOR') {
        status = 400;
    } else if (['NODE_NOT_FOUND', 'SOURCE_NOT_FOUND', 'ENOENT', 'ENOTDIR'].includes(errorCode)) {
        status = 404;
    } else if (errorCode === 'AMBIGUOUS_NODE') {
        status = 409;
    } else if (errorCode === 'SDK_CAPABILITY_REQUIRED') {
        status = 501;
    } else if (error.message?.startsWith('CodeGraph already initialized in ')) {
        status = 409;
        errorCode = 'ALREADY_INITIALIZED';
    } else if (error.message?.startsWith('CodeGraph not initialized in ')) {
        status = 409;
        errorCode = 'NOT_INITIALIZED';
    }
    const detail = { code: errorCode, message: error.message || 'Request failed.' };
    if (error.candidates) detail.candidates = error.candidates;
    if (error.result) detail.result = error.result;
    return { status, body: { error: detail } };
}

/** HTTP adapter for repository operations. */
export function createHttpApi() {
    const manager = new RepositoryManager();
    return new Elysia({ adapter: node() })
        .use(openapi({ path: '/doc', specPath: '/doc/json', documentation: apiDocumentation }))
        .onError(({ code, error, set }) => {
            const response = errorResponse(code, error);
            set.status = response.status;
            return response.body;
        })
        .post('/initialize', async ({ body }) => {
            // Validate the language before asking the SDK to create a database.
            try {
                normalizeLanguages(body.options?.language, codegraph);
            } catch (error) {
                error.code = 'INVALID_SELECTOR';
                throw error;
            }
            const repository = await manager.getRepository(body.projectRoot);
            return repository.initialize(body.options);
        }, { detail: routeDocumentation('initialize', '初始化仓库', '仅用于尚未建库的仓库。索引完成后缓存可查询符号节点，并构建函数、类、文件依赖图。', resultSchema.initialize, '仓库管理'), body: t.Object({
            projectRoot,
            options: t.Optional(t.Object({ language: t.Optional(t.Union([
                t.String({ minLength: 1 }),
                t.Array(t.String({ minLength: 1 }), { minItems: 1 }),
                t.Null()
            ], { description: '语言名称或非空语言数组；省略或 null 时索引全部支持的语言', examples: ['python', ['python', 'javascript'], null] })) }))
        }) })
        .post('/sync', async ({ body }) => {
            const repository = await manager.getRepository(body.projectRoot);
            return repository.sync();
        }, { body: rootBody, detail: routeDocumentation('sync', '同步代码索引', '沿用初始化语言策略更新索引、刷新节点缓存并全量重建依赖图。等待同步完成后再查询。', resultSchema.sync, '仓库管理') })
        .post('/getTypeContext', async ({ body }) => {
            const repository = await manager.getRepository(body.projectRoot);
            return repository.getTypeContext(body.key);
        }, { body: keyBody, detail: routeDocumentation('getTypeContext', '查询类型成员与基类', '复用 SDK 包含关系和类型层级，返回直接成员及沿 extends/implements 向上的基类。不将成员视为已调用函数。', resultSchema.getTypeContext) })
        .post('/getAllFunctions', async ({ body }) => {
            const repository = await manager.getRepository(body.projectRoot);
            return repository.getAllFunctions();
        }, { body: rootBody, detail: routeDocumentation('getAllFunctions', '获取所有函数和方法', '返回 function 和 method 的 key 数组（冲突符号包含 symbolId），按内部节点的文件路径、起始行号和 ID 排序。复用 SDK 语法树、导入及继承证据附 testIdentity（framework/role/suite/name/displayName），GoogleTest 另含 macro。覆盖 pytest/unittest、JUnit、xUnit/NUnit/MSTest 和 Rust 测试属性；返回 key 可直接用于后续查询。', resultSchema.getAllFunctions) })
        .post('/getCallees', async ({ body }) => {
            const repository = await manager.getRepository(body.projectRoot);
            return repository.getCallees(body.key);
        }, { body: keyBody, detail: routeDocumentation('getCallees', '查询直接调用与引用关系', 'key 必须唯一匹配函数或方法。从预构建依赖图读取调用关系，返回入口 key、去重后的直接被调用函数 key、references 中直接引用的常量/变量/枚举/类型别名 key、decorators 中应用于入口的装饰器目标 key、instantiates 中直接实例化的类型 key 及原生 calls/decorates/instantiates/references 边；边保留自递归调用，不递归展开被调用函数的装饰器。', resultSchema.getCallees) })
        .post('/getContent', async ({ body }) => {
            const repository = await manager.getRepository(body.projectRoot);
            return repository.getContent(body.input);
        }, { detail: routeDocumentation('getContent', '获取符号或文件源码', 'input 支持函数、方法、类型、变量、常量和类型别名的 key，或 { kind: "file", filePath }。C++ 类型会全局查找类外方法实现，C# partial 会查找匹配部分并合并到 source；node 和 filePath 保留输入位置。完整文件没有对应 file 节点时 node 为 null。', resultSchema.getContent), body: t.Object({
            projectRoot,
            input: t.Union([nodeKey, t.Object({ kind: t.Literal('file'), filePath: t.String({ minLength: 1, description: '仓库内文件的相对路径', examples: ['src/worker.py'] }) })])
        }) })
        .post('/getLocation', async ({ body }) => {
            const repository = await manager.getRepository(body.projectRoot);
            return repository.getLocation(body.key);
        }, { body: keyBody, detail: routeDocumentation('getLocation', '查询函数或方法的位置', '返回函数或方法的 key、相对文件路径及最近所属 class、struct 或 interface 的 key。优先使用 SDK 包含关系；C++ 类外方法缺少该关系时，结合限定名、using namespace 和头文件可见性解析所属类。无法确定时 container 为 null，多个候选时返回 AMBIGUOUS_NODE。', resultSchema.getLocation) })
        .post('/getDependencies', async ({ body }) => {
            const repository = await manager.getRepository(body.projectRoot);
            return repository.getDependencies(body.level, body.input);
        }, { body: t.Object({
            projectRoot,
            level: t.Union([t.Literal('class'), t.Literal('file')], { description: '依赖聚合层级' }),
            input: t.Union([nodeKey, fileSelector])
        }), detail: routeDocumentation('getDependencies', '查询 class 或 file 依赖', '从预构建依赖图查询直接依赖并按目标去重。class 仅按 SDK 包含关系聚合，支持 calls、extends、implements、instantiates、references、decorates；file 还包含 imports。Python 基类绑定定义也加入 dependencies，并以可选 bindings 标明原始引用；不冒充真实类型继承。class 目标和文件目标分别返回符号 key 与文件选择器。', resultSchema.getDependencies) })
        .post('/getFileImports', async ({ body }) => {
            const repository = await manager.getRepository(body.projectRoot);
            return repository.getFileImports(body.filePath);
        }, { body: fileBody, detail: routeDocumentation('getFileImports', '查询文件的结构化导入', '按需使用 SDK 解析目标文件，返回完整坐标、原文、绑定及逐绑定 resolution；单个项目目标保留 targetFilePath，多个目标返回 targetFilePaths。支持 Python future 指令；项目目标复用 SDK 解析与有效定义证据，未确认来源返回 unresolved。', resultSchema.getFileImports) })
        .post('/getFileSymbols', async ({ body }) => {
            const repository = await manager.getRepository(body.projectRoot);
            return repository.getFileSymbols(body.filePath);
        }, { body: fileBody, detail: routeDocumentation('getFileSymbols', '查询文件内全部符号', '符号列表复用 SDK 索引，包含 trait 等种类、symbolId 消歧及外层 container。复用 SDK 语法树补全声明头范围，并返回顶层初始化语句块及 definedNames；不进行独立全库源码扫描。', resultSchema.getFileSymbols) });
}
