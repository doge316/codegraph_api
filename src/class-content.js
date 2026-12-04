import fs from 'node:fs/promises';
import path from 'node:path';
import { createCppOwnerResolver, cppMethodScope } from './cpp-owner.js';
import { createSyntaxSession } from './sdk-syntax.js';

const TYPE_KINDS = ['class', 'struct', 'interface'];
const compare = (a, b) => (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0)
    || a.startLine - b.startLine || a.startColumn - b.startColumn || a.id.localeCompare(b.id);

function ambiguity(message, candidates) {
    const error = new Error(message);
    error.code = 'AMBIGUOUS_NODE';
    error.candidates = [...candidates].sort(compare);
    throw error;
}

// getCode returns whole lines. Restrict assembled fragments to the indexed declaration,
// so two declarations on one line do not duplicate each other or include unrelated code.
async function fragment(cg, node, syntax) {
    const source = await cg.getCode(node.id);
    if (source == null) {
        const error = new Error(`The indexed source is unavailable: ${node.filePath}; sync the repository.`);
        error.code = 'SOURCE_NOT_FOUND';
        throw error;
    }
    const declaration = syntax ? (await syntax.file(node.filePath)).declaration(node) : null;
    if (declaration) {
        const model = await syntax.file(node.filePath);
        let end = declaration.endIndex;
        if (TYPE_KINDS.includes(node.kind) && model.source[end] === ';') end++;
        return {
            source: model.source.slice(declaration.startIndex, end),
            span: { filePath: node.filePath, startLine: declaration.startLine, endLine: declaration.endLine }
        };
    }
    const lines = source.split('\n');
    const last = lines.length - 1;
    if (Number.isInteger(node.endColumn)) {
        let end = node.endColumn;
        if (TYPE_KINDS.includes(node.kind) && lines[last][end] === ';') end++;
        lines[last] = lines[last].slice(0, end);
    }
    if (Number.isInteger(node.startColumn)) {
        const prefix = lines[0].slice(0, node.startColumn);
        // The SDK range can begin inside a same-line C++ template wrapper.
        if (node.language !== 'cpp' || !/^\s*(?:template\s*<[\s\S]*>\s*)+$/.test(prefix)) {
            lines[0] = lines[0].slice(node.startColumn);
        }
    }
    return { source: lines.join('\n'), span: { filePath: node.filePath, startLine: node.startLine, endLine: node.endLine } };
}

function contains(outer, inner) {
    if (outer.filePath !== inner.filePath) return false;
    const startsBefore = outer.startLine < inner.startLine
        || outer.startLine === inner.startLine && outer.startColumn <= inner.startColumn;
    const endsAfter = outer.endLine > inner.endLine
        || outer.endLine === inner.endLine && outer.endColumn >= inner.endColumn;
    return startsBefore && endsAfter;
}

async function assemble(cg, nodes, syntax) {
    const unique = [...new Map(nodes.map(n => [n.id, n])).values()].sort((a, b) =>
        Number(TYPE_KINDS.includes(b.kind)) - Number(TYPE_KINDS.includes(a.kind)) || compare(a, b));
    // Members already present in a class body must not be appended again.
    const outermost = unique.filter((n, i) => !unique.some((other, j) =>
        other.id !== n.id && contains(other, n) && (!contains(n, other) || j < i)));
    // A session owns cached trees, so finish each fragment before the next parse.
    const fragments = [];
    for (const node of outermost) fragments.push(await fragment(cg, node, syntax));
    return {
        source: fragments.map(part => part.source).join('\n\n'),
        spans: fragments.map(part => part.span)
    };
}

function declarationInfo(source, node) {
    const clean = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|@?"(?:""|\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ' ');
    const escaped = node.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const declaration = new RegExp(`\\b(class|struct|interface)\\s+${escaped}\\b\\s*(?:<([^>{}]*)>)?`).exec(clean.split('{', 1)[0]);
    if (!declaration) return null;
    return {
        partial: /\bpartial\s*$/.test(clean.slice(0, declaration.index)),
        arity: declaration[2] ? declaration[2].split(',').length : 0
    };
}

// Project files, when present, prevent a global name match from joining separate apps.
// Without project files the indexed repository is the search scope, as with SDK lookup.
async function projectScope(projectRoot, filePath, cache) {
    const root = path.resolve(projectRoot);
    let dir = path.dirname(path.resolve(root, filePath));
    while (dir === root || dir.startsWith(root + path.sep)) {
        if (!cache.has(dir)) cache.set(dir, fs.readdir(dir));
        const names = (await cache.get(dir)).filter(name => name.endsWith('.csproj'));
        if (names.length > 1) return { ambiguous: true };
        if (names.length === 1) return { id: path.join(dir, names[0]) };
        if (dir === root) break;
        dir = path.dirname(dir);
    }
    return { id: root };
}

async function csharpContent(cg, projectRoot, node, syntax) {
    const snippets = new Map();
    const info = async n => {
        if (!snippets.has(n.id)) snippets.set(n.id, fragment(cg, n, syntax));
        return declarationInfo((await snippets.get(n.id)).source, n);
    };
    const selected = await info(node);
    if (!selected?.partial) return null;
    const candidates = cg.getNodesByKind(node.kind).filter(n => n.language === 'csharp'
        && n.qualifiedName === node.qualifiedName);
    const directoryCache = new Map();
    const scope = await projectScope(projectRoot, node.filePath, directoryCache);
    if (scope.ambiguous) ambiguity('Multiple C# projects make partial ownership ambiguous.', candidates);
    const parentSignature = async n => {
        const parents = cg.getAncestors(n.id).filter(p => TYPE_KINDS.includes(p.kind));
        return JSON.stringify(await Promise.all(parents.map(async p => [p.qualifiedName, (await info(p))?.arity])));
    };
    const parent = await parentSignature(node);
    const parts = [node];
    for (const candidate of candidates) {
        if (candidate.id === node.id) continue;
        const candidateInfo = await info(candidate);
        if (!candidateInfo?.partial || candidateInfo.arity !== selected.arity) continue;
        const candidateScope = await projectScope(projectRoot, candidate.filePath, directoryCache);
        if (candidateScope.ambiguous) ambiguity('Multiple C# projects make partial ownership ambiguous.', [node, candidate]);
        if (candidateScope.id !== scope.id || await parentSignature(candidate) !== parent) continue;
        parts.push(candidate);
    }
    return assemble(cg, parts, syntax);
}

async function cppContent(cg, projectRoot, node, syntax) {
    const resolver = createCppOwnerResolver(cg, projectRoot);
    const { types } = resolver;
    const methods = cg.getNodesByKind('method').filter(n => n.language === 'cpp');
    const members = [node];
    const scopes = new Set([node.qualifiedName]);
    // Nested declarations are already in the source, but their out-of-line members belong in full class content too.
    for (const type of types) {
        if (cg.getAncestors(type.id).some(parent => parent.id === node.id)) scopes.add(type.qualifiedName);
    }
    for (const method of methods) {
        const scope = cppMethodScope(method);
        if (!scope) continue;
        if (!scopes.has(scope) && ![...scopes].some(name => name.endsWith(`::${scope}`))) continue;
        const match = await resolver.resolve(method, scopes);
        if (match && (match.id === node.id || cg.getAncestors(match.id).some(n => n.id === node.id))) members.push(method);
    }
    return assemble(cg, members, syntax);
}

/** No persistent association cache: each class query scans the current SDK index. */
export async function getClassContent(cg, projectRoot, node) {
    if (!node.qualifiedName || !TYPE_KINDS.includes(node.kind)) return null;
    if (!['cpp', 'csharp'].includes(node.language)) return null;
    const syntax = typeof cg.getProjectRoot === 'function' ? createSyntaxSession(cg, projectRoot) : null;
    try {
        return node.language === 'cpp' ? await cppContent(cg, projectRoot, node, syntax)
            : await csharpContent(cg, projectRoot, node, syntax);
    } finally { syntax?.close(); }
}
