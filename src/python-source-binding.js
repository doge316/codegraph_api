import { createRequire } from 'node:module';
import path from 'node:path';
const require = createRequire(import.meta.url);
let imports;
function sdkImports() {
    const pkg = path.dirname(require.resolve(`@colbymchenry/codegraph-${process.platform}-${process.arch}/package.json`));
    return imports ??= require(path.join(pkg, 'lib/dist/resolution/import-resolver.js'));
}

// Reuse the pinned SDK's import parser/resolver to prove the module origin.
// Indexed import signatures suffice here: no execution or source-text guessing.
export function pythonSourceBinding(cg, node, reference) {
    const { extractImportMappings, resolveViaImport } = sdkImports();
    const files = new Set(cg.getFiles().map(file => file.path));
    const importSource = file => cg.getNodesInFile(file).filter(n => n.kind === 'import').map(n => n.signature || '').join('\n');
    const context = {
        getNodesByName: name => cg.getNodesByName(name),
        getNodesByKind: kind => cg.getNodesByKind(kind),
        getNodesInFile: file => cg.getNodesInFile(file),
        getNodesByQualifiedName: name => cg.getNodesByQualifiedName(name),
        getImportMappings: (file, language) => extractImportMappings(file, importSource(file), language),
        readFile: importSource,
        fileExists: file => files.has(file),
        getAllFiles: () => [...files],
        getProjectRoot: () => ''
    };
    const resolved = resolveViaImport({ ...reference, filePath: node.filePath, language: 'python', referenceKind: 'references' }, context);
    if (resolved) {
        const target = cg.getNode(resolved.targetNodeId);
        if (target && ['variable', 'constant', 'type_alias'].includes(target.kind)) return target;
        return null;
    }
    // An unqualified local binding is valid evidence only when unique and earlier.
    if (reference.referenceName.includes('.')) return null;
    const matches = cg.getNodesByName(reference.referenceName).filter(n => ['variable', 'constant', 'type_alias'].includes(n.kind)
        && n.filePath === node.filePath && n.startLine < node.startLine);
    return matches.length === 1 ? matches[0] : null;
}

// Dependency evidence can include multiple definitions of the same lexical
// binding (for example TYPE_CHECKING branches). None is asserted to be the
// runtime class. Keep all definitions needed to reconstruct that binding.
export function pythonSourceBindings(cg, node, reference) {
    if (reference.referenceName.includes('.')) {
        const target = pythonSourceBinding(cg, node, reference);
        return target ? [target] : [];
    }
    const scopes = (node.qualifiedName || node.name).split('::').slice(0, -1);
    const matches = cg.getNodesByName(reference.referenceName).filter(n => ['variable', 'constant', 'type_alias'].includes(n.kind)
        && n.filePath === node.filePath && n.startLine < node.startLine);
    for (let i = scopes.length; i >= 0; i--) {
        const qualified = [...scopes.slice(0, i), reference.referenceName].join('::');
        const definitions = matches.filter(n => n.qualifiedName === qualified);
        if (definitions.length) return definitions;
    }
    return [];
}
