// Documentation schemas describe SDK results without changing response validation.
const object = (properties, required = Object.keys(properties)) => ({
    type: 'object', properties, required, additionalProperties: true
});
const string = { type: 'string' };
const integer = { type: 'integer' };
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const array = (items) => ({ type: 'array', items });
const nullable = (schema) => ({ anyOf: [schema, { type: 'null' }] });
const json = (schema, description) => ({
    description, content: { 'application/json': { schema } }
});

export const apiDocumentation = {
    info: {
        title: 'CodeGraph API',
        version: '1.0.0',
        description: '代码仓库初始化、同步与查询。projectRoot 必须是服务所在机器上的仓库绝对路径。已有仓库可直接查询；同一仓库更新完成后再查询，源码变动后需同步并重新获取 key。'
    },
    tags: [
        { name: '仓库管理', description: '创建和更新仓库索引' },
        { name: '代码查询', description: '查询函数、源码、调用关系及位置' }
    ],
    components: { schemas: {
        NodeKey: {
            ...object({
                symbolId: { type: 'string', description: '仅用于同名同文件同行符号消歧，索引重建后须重新获取' },
                name: { type: 'string', description: '符号名称' },
                filePath: { type: 'string', description: '仓库相对路径' },
                startLine: { type: 'integer', minimum: 1, description: '起始行号，从 1 开始' }
            }),
            required: ['name', 'filePath', 'startLine'],
            additionalProperties: false,
            example: { name: 'run', filePath: 'src/worker.py', startLine: 8 }
        },
        TestIdentity: object({
            framework: { type: 'string', enum: ['googletest', 'pytest', 'unittest', 'junit', 'xunit', 'nunit', 'mstest', 'rust'] },
            role: { type: 'string', enum: ['case', 'fixture', 'hook'] },
            macro: string, suite: nullable(string), name: string, displayName: string
        }, ['framework', 'role', 'suite', 'name', 'displayName']),
        FunctionEntry: object({ name: string, filePath: string, startLine: integer, symbolId: string, testIdentity: ref('TestIdentity') }, ['name', 'filePath', 'startLine']),
        Node: {
            ...object({
                id: string, kind: string, name: string, qualifiedName: string,
                filePath: string, language: string, startLine: integer, endLine: integer,
                startColumn: integer, endColumn: integer, updatedAt: { type: 'number' }
            }),
            description: 'SDK 原生节点，列出公共必需字段；可包含 signature、docstring 等额外字段。'
        },
        Edge: object({
            source: string, target: string, kind: string,
            metadata: { type: 'object', additionalProperties: true },
            line: integer, column: integer, provenance: string
        }, ['source', 'target', 'kind']),
        IndexResult: object({
            success: { type: 'boolean' }, filesIndexed: integer, filesSkipped: integer,
            filesErrored: integer, nodesCreated: integer, edgesCreated: integer,
            errors: array({ type: 'object', additionalProperties: true }),
            durationMs: { type: 'number' }
        }),
        SyncResult: object({
            filesChecked: integer, filesAdded: integer, filesModified: integer,
            filesRemoved: integer, nodesUpdated: integer, durationMs: { type: 'number' }
        }),
        TypeContextResult: object({ key: ref('NodeKey'), members: array(object({ key: ref('NodeKey'), node: ref('Node') })), initializers: array(object({ key: ref('NodeKey'), node: ref('Node'), edge: ref('Edge') })), bases: array(object({ key: ref('NodeKey'), node: ref('Node') })), edges: array(ref('Edge')), bindings: array({ type: 'object', additionalProperties: true }), unresolved: array({ type: 'object', additionalProperties: true }) }),
        CallResult: object({ entry: ref('NodeKey'), functions: array(ref('NodeKey')), decorators: array(ref('NodeKey')), instantiates: array(ref('NodeKey')), references: array(ref('NodeKey')), edges: array(ref('Edge')) }),
        ContentResult: object({
            testIdentity: ref('TestIdentity'),
            node: nullable(ref('Node')),
            filePath: { type: 'string', description: '输入节点所在文件；合并类型源码可能还来自其他文件' },
            source: { type: 'string', description: '源码文本；C++ 类型包含已索引类外方法，C# partial 包含匹配部分，片段以空行连接' },
            spans: { type: 'array', items: object({ filePath: string, startLine: integer, endLine: integer }), description: '各源码片段的文件与起止行坐标，按拼接顺序排列' }
        }, ['node', 'filePath', 'source']),
        LocationResult: object({
            key: ref('NodeKey'), filePath: string,
            container: nullable(ref('NodeKey')),
            containers: { type: 'array', items: object({ name: string, filePath: string, startLine: integer, endLine: integer, kind: string, symbolId: string }, ['name', 'filePath', 'startLine', 'kind']), description: '由内到外的完整外层容器链，含 namespace' },
            fixture: { ...ref('NodeKey'), description: 'TEST_F / TEST_P 对应的 fixture 类 key，仅 GoogleTest 宏函数填充' }
        }, ['key', 'filePath', 'container', 'containers']),
        FileSelector: object({ kind: { type: 'string', enum: ['file'] }, filePath: string }),
        DependencyResult: object({
            entry: { anyOf: [ref('NodeKey'), ref('FileSelector')] },
            dependencies: { type: 'array', items: { anyOf: [ref('NodeKey'), ref('FileSelector')] } },
            bindings: array(object({ key: ref('NodeKey'), reference: { type: 'object', additionalProperties: true } }))
        }, ['entry', 'dependencies']),
        ImportResolution: { oneOf: [
            object({ kind: { type: 'string', enum: ['project'] }, targetFilePath: string }),
            object({ kind: { type: 'string', enum: ['project'] }, targetFilePaths: array(string) }),
            object({ kind: { type: 'string', enum: ['external'] } }),
            object({ kind: { type: 'string', enum: ['unresolved'] }, targetFilePaths: array(string) }, ['kind'])
        ] },
        ImportBinding: object({ importedName: string, localName: string, isWildcard: { type: 'boolean' }, resolution: ref('ImportResolution') }, ['importedName', 'localName', 'isWildcard']),
        ImportEntry: object({
            startLine: integer,
            endLine: integer,
            source: string,
            moduleSpecifier: string,
            bindings: array(ref('ImportBinding')),
            resolution: ref('ImportResolution')
        }, ['startLine', 'endLine', 'source', 'moduleSpecifier', 'bindings', 'resolution']),
        FileImportsResult: object({ filePath: string, imports: array(ref('ImportEntry')) }, ['filePath', 'imports']),
        SymbolEntry: object({
            key: ref('NodeKey'), kind: string, qualifiedName: string,
            startLine: integer, endLine: integer,
            container: nullable(ref('NodeKey'))
        }),
        TopLevelBlock: object({
            startLine: integer, endLine: integer, kind: string,
            definedNames: array(string)
        }),
        FileSymbolsResult: object({
            filePath: string,
            symbols: array(ref('SymbolEntry')),
            topLevelBlocks: array(ref('TopLevelBlock'))
        }, ['filePath', 'symbols', 'topLevelBlocks']),
        ErrorResponse: object({ error: object({
            code: string, message: string, candidates: array(ref('Node')),
            result: { type: 'object', additionalProperties: true }
        }, ['code', 'message']) })
    } }
};

export function routeDocumentation(operationId, summary, description, schema, tag = '代码查询') {
    return {
        operationId, summary, description, tags: [tag],
        responses: {
            200: json(schema, '操作成功，直接返回业务结果'),
            400: json(ref('ErrorResponse'), 'JSON、参数、语言或节点类型无效'),
            404: json(ref('ErrorResponse'), '仓库、文件、节点或源码不存在'),
            409: json(ref('ErrorResponse'), '未初始化、重复初始化或节点匹配歧义'),
            500: json(ref('ErrorResponse'), 'SDK、数据库或文件系统内部错误'),
            501: json(ref('ErrorResponse'), '目标文件所需 SDK grammar 不可用，错误码 SDK_CAPABILITY_REQUIRED')
        }
    };
}

export const resultSchema = {
    initialize: { anyOf: [ref('IndexResult'), ref('SyncResult')] },
    sync: ref('SyncResult'),
    getAllFunctions: array(ref('FunctionEntry')),
    getTypeContext: ref('TypeContextResult'),
    getCallees: ref('CallResult'),
    getContent: ref('ContentResult'),
    getLocation: ref('LocationResult'),
    getDependencies: ref('DependencyResult'),
    getFileImports: ref('FileImportsResult'),
    getFileSymbols: ref('FileSymbolsResult')
};
