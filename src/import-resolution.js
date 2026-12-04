import { PYTHON_STDLIB } from './python-stdlib.js';

const semanticNode = node => node && !['import', 'export', 'parameter'].includes(node.kind);
const unique = values => [...new Set(values)].sort();
const project = paths => paths.length === 1 ? { kind: 'project', targetFilePath: paths[0] }
    : { kind: 'project', targetFilePaths: paths };

export function summarizeResolutions(results) {
    const paths = unique(results.flatMap(result => result.targetFilePaths || (result.targetFilePath ? [result.targetFilePath] : [])));
    if (results.length && results.every(result => result.kind === 'project')) return project(paths);
    if (results.length && results.every(result => result.kind === 'external')) return { kind: 'external' };
    return { kind: 'unresolved', ...(paths.length ? { targetFilePaths: paths } : {}) };
}

/** Only inspect dependency manifests near the query root, never load project code. */
export function createExternalClassifier(context) {
    let pythonRequirements;
    let javaGroups;
    const read = file => context.readFile(file) || '';
    return (language, specifier, node) => {
        if (specifier.startsWith('.')) return false;
        if (language === 'python') {
            const root = specifier.split('.')[0];
            if (PYTHON_STDLIB.has(root)) return true;
            if (!pythonRequirements) {
                pythonRequirements = new Set();
                for (const file of ['requirements.txt', 'requirements-dev.txt', 'requirements-test.txt']) {
                    for (const line of read(file).split(/\r?\n/)) {
                        const name = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[|[<>=!~;]|$)/.exec(line)?.[1];
                        if (name) pythonRequirements.add(name.toLowerCase().replace(/[-.]/g, '_'));
                    }
                }
                // PEP 621 and Poetry names whose distribution/import spelling agrees.
                const toml = read('pyproject.toml');
                const dependencies = /(?:^|\n)\s*dependencies\s*=\s*\[([\s\S]*?)\]/g;
                for (const section of toml.matchAll(dependencies)) {
                    for (const item of section[1].matchAll(/["']([A-Za-z0-9][A-Za-z0-9._-]*)/g)) pythonRequirements.add(item[1].toLowerCase().replace(/[-.]/g, '_'));
                }
            }
            return pythonRequirements.has(root.toLowerCase());
        }
        if (language === 'java') {
            if (/^(?:java\.|javax\.|org\.junit\.)/.test(specifier)) return true;
            if (!javaGroups) javaGroups = unique([...read('pom.xml').matchAll(/<dependency\b[^>]*>([\s\S]*?)<\/dependency>/g)]
                .map(match => /<groupId>\s*([^<]+?)\s*<\/groupId>/.exec(match[1])?.[1]).filter(Boolean));
            return javaGroups.some(group => specifier.startsWith(group + '.'));
        }
        if (language === 'csharp') return /^(?:System(?:\.|$)|Xunit(?:\.|$)|NUnit\.|Microsoft\.VisualStudio\.TestTools\.)/.test(specifier);
        if (language === 'rust') return /^(?:std|core|alloc|proc_macro)::/.test(specifier);
        if (language === 'c' || language === 'cpp') {
            // An unresolved <...> names a non-project include search, while a
            // missing quoted header has no evidence that it belongs outside.
            return node?.childForFieldName('path')?.type === 'system_lib_string';
        }
        return false;
    };
}

/** No generic resolved candidate is accepted as a declaration without validation. */
export function resolveImportTargets(cg, session, model, file, entry, sdkImports, binding) {
    const specifier = entry.moduleSpecifier;
    if (specifier === '__future__' && model.language === 'python') return { kind: 'external' };
    const at = { fromNodeId: model.nodes.find(n => n.kind === 'file')?.id || '',
        referenceKind: 'references', filePath: file, language: model.language,
        line: entry.node.startPosition.row + 1, column: entry.node.startPosition.column };
    const context = Object.create(session.context);
    // Repeated aliases and same-line statements must not borrow another import's mapping.
    context.getImportMappings = (targetFile, language) => targetFile === file
        ? sdkImports.extractImportMappings(file, entry.node.text, language)
        : session.context.getImportMappings(targetFile, language);
    const paths = [];
    const acceptNode = node => { if (semanticNode(node) && node.filePath) paths.push(node.filePath); };
    if (['java', 'csharp'].includes(model.language)) {
        const qualified = specifier.replace(/\.\*$/, '').replace(/^global::/, '');
        const names = [qualified, qualified.replace(/\.([^.]+)$/, '::$1')];
        for (const name of names) for (const node of cg.getNodesByQualifiedName(name)) acceptNode(node);
        // A namespace/package import can legitimately cover several project files.
        if ((!binding || binding.isWildcard) && !paths.length) {
            for (const kind of ['namespace', 'module']) {
                for (const node of cg.getNodesByKind(kind)) {
                    if (node.language === model.language && node.qualifiedName === qualified) acceptNode(node);
                }
            }
        }
    } else {
        if (binding && !binding.isWildcard && model.language !== 'c' && model.language !== 'cpp') {
            const hit = sdkImports.resolveViaImport({ ...at, referenceName: binding.localName }, context);
            if (hit) acceptNode(cg.getNode(hit.targetNodeId));
        }
        // A binding's missing name must not silently resolve to the containing module.
        if (!paths.length && (!binding || binding.isWildcard || model.language !== 'python')) {
            let target = sdkImports.resolveImportPath(specifier, file, model.language, context);
            if (!target && model.language === 'python') target = sdkImports.findPythonModuleFile(specifier, context, file)?.filePath;
            if (target) paths.push(target);
        }
        if (!paths.length && model.language === 'python' && binding) {
            const mappings = sdkImports.extractImportMappings(file, entry.node.text, 'python');
            const mapping = mappings.find(m => m.localName === binding.localName);
            const module = mapping?.isNamespace ? specifier : specifier.endsWith('.')
                ? specifier + binding.importedName : `${specifier}.${binding.importedName}`;
            const target = sdkImports.resolveImportPath(module, file, 'python', context)
                || sdkImports.findPythonModuleFile(module, context, file)?.filePath;
            if (target) paths.push(target);
        }
    }
    // Indexed evidence is only a fallback when it identifies this binding exactly.
    if (!paths.length) {
        const ids = model.nodes.filter(n => n.kind === 'file' || n.kind === 'import').map(n => n.id);
        const edges = cg.getOutgoingEdgesFrom(ids, ['imports']).filter(edge => edge.line === at.line
            && edge.column === at.column && edge.metadata?.refName === (binding?.localName || specifier));
        const targets = cg.getNodesByIds(edges.map(edge => edge.target));
        for (const node of targets.values()) if (node.filePath !== file) acceptNode(node);
    }
    if (paths.length) return project(unique(paths.map(value => value.replace(/\\/g, '/'))));
    const external = session.isExternal(model.language, specifier, entry.node)
        || !['python', 'java', 'csharp', 'c', 'cpp', 'rust'].includes(model.language)
            && sdkImports.isExternalImport(specifier, model.language, context);
    return { kind: external ? 'external' : 'unresolved' };
}
