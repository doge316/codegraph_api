import fs from 'node:fs/promises';
import { googleTestIdentity, createTestIdentityResolver } from './test-identity.js';
import codegraph from '@colbymchenry/codegraph';
import { sdkKeyMapper } from './symbol-key.js';
import path from 'node:path';
import { getClassContent } from './class-content.js';
import { createCppOwnerResolver, createVisibleFilesResolver } from './cpp-owner.js';
import { cppUsingNamespaces, cppEnclosingNamespaces } from './cpp-using-namespaces.js';
import { createSyntaxSession, importStatements, resolveImport, topLevelBlocks, syntaxTestContext, syntaxContainers } from './sdk-syntax.js';

function apiError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function normalizeFilePath(filePath) {
    if (typeof filePath !== 'string' || filePath.trim().length === 0 || filePath.includes('\0')) {
        throw apiError('INVALID_SELECTOR', 'filePath must be a non-empty project-relative path.');
    }
    const normalized = path.posix.normalize(filePath.replace(/\\/g, '/'));
    if (path.posix.isAbsolute(normalized) || path.win32.isAbsolute(filePath) || normalized === '..' || normalized.startsWith('../')) {
        throw apiError('INVALID_SELECTOR', 'filePath must stay inside the project root.');
    }
    return normalized;
}

async function checkedFile(projectRoot, filePath) {
    const normalized = normalizeFilePath(filePath);
    const root = await fs.realpath(projectRoot);
    const absolutePath = await fs.realpath(path.join(root, normalized));
    const relativePath = path.relative(root, absolutePath);
    if (relativePath === '..' || relativePath.startsWith('..' + path.sep) || path.isAbsolute(relativePath)) {
        throw apiError('INVALID_SELECTOR', 'The file resolves outside the project root.');
    }
    if (!(await fs.stat(absolutePath)).isFile()) throw apiError('INVALID_SELECTOR', 'filePath must reference a file.');
    return { normalized, absolutePath };
}

async function fixtureClass(cg, node, identity, ancestors, projectRoot) {
    const visible = createVisibleFilesResolver(cg)(node.filePath);
    const types = ['class', 'struct'].flatMap(kind => cg.getNodesByKind(kind))
        .filter(type => type.language === 'cpp' && visible.has(type.filePath));
    const choose = qualifiedNames => {
        const matches = types.filter(type => qualifiedNames.includes(type.qualifiedName || type.name));
        if (matches.length > 1) {
            const error = apiError('AMBIGUOUS_NODE', `Multiple visible fixture classes match ${identity.suite}.`);
            error.candidates = matches.sort(compareNodes);
            throw error;
        }
        return matches[0] || null;
    };
    for (const scope of ancestors.filter(a => ['namespace', 'class', 'struct'].includes(a.kind))) {
        const match = choose([`${scope.qualifiedName || scope.name}::${identity.suite}`]);
        if (match) return match;
    }
    // Using directives may appear inside a namespace as well as at file scope.
    const source = projectRoot ? await fs.readFile((await checkedFile(projectRoot, node.filePath)).absolutePath, 'utf8') : null;
    if (source) for (const namespace of cppEnclosingNamespaces(source, node)) {
        const match = choose([`${namespace}::${identity.suite}`]);
        if (match) return match;
    }
    const importedScopes = source ? cppUsingNamespaces(source, node) : [];
    return choose([identity.suite, ...importedScopes.map(scope => `${scope}::${identity.suite}`)]);
}

function isFunction(node) {
    return node && (node.kind === 'function' || node.kind === 'method');
}

function toKey(node) {
    return { name: node.name, filePath: node.filePath, startLine: node.startLine };
}

export function getDependencies(graph, entry, level) {
    return graph.getDependencies(entry, level);
}

function compareNodes(left, right) {
    return left.filePath.localeCompare(right.filePath)
        || left.startLine - right.startLine
        || left.id.localeCompare(right.id);
}

export async function getLocation(cg, node, projectRoot) {
    if (!isFunction(node)) {
        throw apiError('INVALID_SELECTOR', 'Location queries accept functions or methods.');
    }
    const ancestors = cg.getAncestors(node.id);
    const mapper = typeof cg.getNodesByKind === 'function' ? sdkKeyMapper(cg) : toKey;

    // Build full container chain (inner → outer), including namespaces.
    const CONTAINER_KINDS = new Set(['class', 'struct', 'interface', 'namespace']);
    const TYPE_KINDS_SET = new Set(['class', 'struct', 'interface']);
    let containerNodes = ancestors.filter(a => CONTAINER_KINDS.has(a.kind));

    // Nearest type container for the legacy `container` field.
    let container = ancestors.find(a => TYPE_KINDS_SET.has(a.kind)) || null;
    if (!container && node.language === 'cpp' && node.kind === 'method') {
        container = await createCppOwnerResolver(cg, projectRoot).resolve(node);
        if (container) {
            const ownerChain = [container, ...cg.getAncestors(container.id)].filter(a => CONTAINER_KINDS.has(a.kind));
            const seen = new Set();
            containerNodes = [...ownerChain, ...containerNodes].filter(a => {
                // Reopened namespaces in different files have different crop ranges.
                if (seen.has(a.id)) return false;
                seen.add(a.id);
                return true;
            });
        }
    }

    // TEST_F / TEST_P fixture association.
    let fixture = null;
    const testIdentity = googleTestIdentity(node, `${node.name}${node.signature || ''}`);
    if (testIdentity && ['TEST_F', 'TEST_P', 'TYPED_TEST', 'TYPED_TEST_P'].includes(testIdentity.macro)) {
        const candidate = await fixtureClass(cg, node, testIdentity, ancestors, projectRoot);
        if (candidate) fixture = mapper(candidate);
    }

    const containers = containerNodes.map(a => ({ ...mapper(a), kind: a.kind,
        ...(Number.isInteger(a.endLine) ? { endLine: a.endLine } : {}) }));
    if (projectRoot) {
        const syntax = createSyntaxSession(cg, projectRoot);
        try {
            const extra = [...(container ? await syntaxContainers(syntax, container) : []), ...await syntaxContainers(syntax, node)];
            for (const entry of extra) if (!containers.some(c => c.kind === entry.kind && c.filePath === entry.filePath && c.startLine === entry.startLine)) containers.push(entry);
        } finally { syntax.close(); }
    }
    return {
        key: mapper(node),
        filePath: node.filePath,
        container: container ? mapper(container) : null,
        containers,
        ...(fixture ? { fixture } : {})
    };
}

export async function getAllFunctions(cg, projectRoot) {
    const key = sdkKeyMapper(cg);
    const identify = createTestIdentityResolver(cg);
    const syntax = projectRoot ? createSyntaxSession(cg, projectRoot) : null;
    try {
        const result = [];
        for (const node of cg.getNodesByKind('function').concat(cg.getNodesByKind('method')).sort(compareNodes)) {
            const model = syntax ? await syntax.file(node.filePath, { required: false }) : null;
            const context = model ? syntaxTestContext(cg, syntax, model, node) : {};
            const identity = identify(node, undefined, context);
            result.push({ ...key(node), ...(identity ? { testIdentity: identity } : {}) });
        }
        return result;
    } finally { syntax?.close(); }
}

export function getCallees(graph, node) {
    return graph.getCallees(node);
}

export async function getContent(cg, projectRoot, input) {
    if (input && input.kind === 'file' && input.filePath) {
        const { normalized: filePath, absolutePath } = await checkedFile(projectRoot, input.filePath);
        const fileNodes = cg.getNodesInFile(filePath);
        const fileNode = fileNodes.find(function (node) { return node.kind === 'file'; }) || null;
        return { node: fileNode, filePath: filePath, source: await fs.readFile(absolutePath, 'utf8') };
    }
    const node = input;
    if (!isFunction(node) && node.kind !== 'class' && node.kind !== 'struct' && node.kind !== 'interface' && !['variable', 'constant', 'type_alias'].includes(node.kind)) {
        throw apiError('INVALID_SELECTOR', 'Content queries accept callable/type symbols, variables, constants, type aliases, or files.');
    }
    const merged = await getClassContent(cg, projectRoot, node);
    if (merged) return { node, filePath: node.filePath, source: merged.source, spans: merged.spans };
    const syntax = projectRoot ? createSyntaxSession(cg, projectRoot) : null;
    try {
        const model = syntax ? await syntax.file(node.filePath, { required: false }) : null;
        const declaration = model?.declaration(node);
        const source = declaration ? model.source.slice(declaration.startIndex, declaration.endIndex) : await cg.getCode(node.id);
        if (source == null) throw apiError('SOURCE_NOT_FOUND', 'The indexed symbol source is unavailable; sync the repository.');
        const spans = [{ filePath: node.filePath,
            startLine: declaration?.startLine || node.startLine, endLine: declaration?.endLine || node.endLine }];
        const testId = createTestIdentityResolver(cg)(node, undefined, model ? syntaxTestContext(cg, syntax, model, node) : {});
        return { node, filePath: node.filePath, source, spans, ...(testId ? { testIdentity: testId } : {}) };
    } finally { syntax?.close(); }
}

export async function getFileImports(cg, projectRoot, filePath) {
    const { normalized } = await checkedFile(projectRoot, filePath);
    const syntax = createSyntaxSession(cg, projectRoot);
    try {
        const model = await syntax.file(normalized);
        const entries = importStatements(model, normalized).map(entry => ({
            startLine: entry.node.startPosition.row + 1, endLine: entry.node.endPosition.row + 1,
            source: entry.node.text, moduleSpecifier: entry.moduleSpecifier, bindings: entry.bindings,
            resolution: resolveImport(cg, syntax, model, normalized, entry)
        }));
        return { filePath: normalized, imports: entries.sort((a, b) => a.startLine - b.startLine) };
    } finally { syntax.close(); }
}

const FILE_SYMBOL_KINDS = new Set(codegraph.NODE_KINDS.filter(kind =>
    !['file', 'parameter', 'import', 'export'].includes(kind)));

export async function getFileSymbols(cg, projectRoot, filePath) {
    const { normalized } = await checkedFile(projectRoot, filePath);
    const syntax = createSyntaxSession(cg, projectRoot);
    try {
        const model = await syntax.file(normalized);
        const nodes = cg.getNodesInFile(normalized)
            .filter(n => FILE_SYMBOL_KINDS.has(n.kind));
        const mapper = typeof cg.getNodesByKind === 'function' ? sdkKeyMapper(cg) : toKey;
        // Preserve the nearest indexed lexical container, including traits and enums.
        const containerOf = (node) => {
            const ancestors = typeof cg.getAncestors === 'function' ? cg.getAncestors(node.id) : [];
            const parent = ancestors.find(a =>
                ['class', 'struct', 'interface', 'trait', 'union', 'protocol', 'enum', 'namespace', 'module', 'function', 'method'].includes(a.kind)
                && a.filePath === node.filePath
            );
            return parent ? mapper(parent) : null;
        };
        const symbols = nodes
            .sort((a, b) => a.startLine - b.startLine || a.id.localeCompare(b.id))
            .map(n => ({
                key: mapper(n),
                kind: n.kind,
                qualifiedName: n.qualifiedName || n.name,
                startLine: model.declaration(n)?.startLine || n.startLine,
                endLine: model.declaration(n)?.endLine || n.endLine,
                container: containerOf(n)
            }));
        return { filePath: normalized, symbols, topLevelBlocks: topLevelBlocks(model) };
    } finally { syntax.close(); }
}
