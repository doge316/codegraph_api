import fs from 'node:fs/promises';
import path from 'node:path';
import { cppUsingNamespaces, cppEnclosingNamespaces } from './cpp-using-namespaces.js';

const TYPE_KINDS = ['class', 'struct', 'interface'];
export function cppMethodScope(node) {
    const suffix = `::${node.name}`;
    return node.qualifiedName?.endsWith(suffix) ? node.qualifiedName.slice(0, -suffix.length) : null;
}

// Query-local caches only: content and location resolve against the current index.
export function createCppOwnerResolver(cg, projectRoot) {
    const types = TYPE_KINDS.flatMap(kind => cg.getNodesByKind(kind)).filter(n => n.language === 'cpp');
    const typesByName = new Map();
    for (const type of types) {
        const entries = typesByName.get(type.qualifiedName) || [];
        entries.push(type);
        typesByName.set(type.qualifiedName, entries);
    }
    const visibility = new Map();
    const visibleFiles = filePath => {
        if (visibility.has(filePath)) return visibility.get(filePath);
        const seen = new Set();
        const pending = [filePath];
        while (pending.length) {
            const file = pending.pop();
            if (seen.has(file)) continue;
            seen.add(file);
            const nodes = cg.getNodesInFile(file);
            const edges = cg.getOutgoingEdgesFrom(nodes.map(n => n.id), ['imports']);
            const targets = cg.getNodesByIds(edges.map(e => e.target));
            for (const target of targets.values()) {
                if (typeof target.filePath === 'string' && target.filePath && target.filePath !== file) pending.push(target.filePath);
            }
        }
        visibility.set(filePath, seen);
        return seen;
    };
    const sources = new Map();
    const sourceFor = async file => {
        if (!sources.has(file)) sources.set(file, fs.readFile(path.join(projectRoot, file), 'utf8'));
        return sources.get(file);
    };
    return {
        types,
        async resolve(method, relevantScopes) {
            const owner = cg.getAncestors(method.id).find(n => TYPE_KINDS.includes(n.kind));
            if (owner) return owner;
            const scope = cppMethodScope(method);
            if (!scope) return null;
            // A namespace-qualified free function is not an out-of-line method.
            if (method.kind !== 'method') return null;
            if (!types.some(type => type.qualifiedName === scope || type.qualifiedName?.endsWith(`::${scope}`))) return null;
            let candidates = typesByName.get(scope) || [];
            const visible = visibleFiles(method.filePath);
            if (!candidates.some(type => visible.has(type.filePath))
                && types.some(type => type.qualifiedName?.endsWith(`::${scope}`))) {
                for (const namespace of cppEnclosingNamespaces(await sourceFor(method.filePath), method)) {
                    const lexical = (typesByName.get(`${namespace}::${scope}`) || []).filter(type => visible.has(type.filePath));
                    if (lexical.length) { candidates = lexical; break; }
                }
            }
            if (!candidates.some(type => visible.has(type.filePath))
                && types.some(type => type.qualifiedName?.endsWith(`::${scope}`))) {
                const imports = cppUsingNamespaces(await sourceFor(method.filePath), method);
                const expanded = new Set(imports.map(namespace => `${namespace}::${scope}`));
                const imported = types.filter(type => expanded.has(type.qualifiedName) && visible.has(type.filePath));
                if (imported.length) candidates = imported;
            }
            if (relevantScopes && !candidates.some(type => relevantScopes.has(type.qualifiedName))) return null;
            const local = candidates.filter(n => n.filePath === method.filePath);
            const reachable = candidates.filter(n => visible.has(n.filePath));
            const matches = local.length ? local : reachable.length ? reachable : candidates;
            if (matches.length > 1) {
                const error = new Error(`Cannot identify the class for ${method.qualifiedName}.`);
                error.code = 'AMBIGUOUS_NODE';
                error.candidates = [...matches].sort((a, b) => a.filePath.localeCompare(b.filePath)
                    || a.startLine - b.startLine || a.id.localeCompare(b.id));
                throw error;
            }
            return matches[0] || null;
        }
    };
}
