import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import codegraph from '@colbymchenry/codegraph';

const require = createRequire(import.meta.url);
// Pin this compatibility boundary to the installed SDK. No copied grammar or parser.
const sdkEntry = require.resolve(`@colbymchenry/codegraph-${process.platform}-${process.arch}/lib/dist/index.js`);
export const sdkModule = relative => require(path.join(path.dirname(sdkEntry), relative));
const grammars = sdkModule('extraction/grammars.js');
const imports = sdkModule('resolution/import-resolver.js');
const field = (node, name) => node?.childForFieldName(name);
export { field };
export function* walk(node, descend = () => true) {
    if (!node) return;
    yield node;
    if (descend(node)) for (const child of node.namedChildren) yield* walk(child, descend);
}
const comment = n => /comment/.test(n.type);
export const bindingNames = node => {
    if (!node) return [];
    if (node.type === 'identifier') return [node.text];
    if (['attribute', 'subscript', 'member_expression'].includes(node.type)) return [];
    return node.namedChildren.flatMap(bindingNames);
};

export function checkedSource(root, file) {
    const realRoot = fs.realpathSync(root);
    const absolute = fs.realpathSync(path.resolve(realRoot, file));
    const relative = path.relative(realRoot, absolute);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw Object.assign(new Error('The source resolves outside the project root.'), { code: 'INVALID_SELECTOR' });
    }
    return fs.readFileSync(absolute, 'utf8');
}

/** A query owns its trees; only explicitly requested/indexed files are read. */
export function createSyntaxSession(cg, root) {
    const models = new Map();
    const queryContext = cg.resolver?.context;
    const context = queryContext || {
        getProjectRoot: () => root,
        readFile: file => { try { return checkedSource(root, file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } },
        fileExists: file => { try { checkedSource(root, file); return true; } catch { return false; } },
        getNodesByName: name => cg.getNodesByName(name),
        getNodesByQualifiedName: name => cg.getNodesByQualifiedName(name),
        getNodesByKind: kind => cg.getNodesByKind(kind),
        getNodesInFile: file => cg.getNodesInFile(file),
        getNodeById: id => cg.getNode(id),
        getAllFiles: () => cg.getFiles().map(file => file.path),
        getImportMappings: (file, language) => imports.extractImportMappings(file, checkedSource(root, file), language)
    };
    return {
        context,
        async file(file, { required = true } = {}) {
            if (models.has(file)) return models.get(file);
            if (models.size >= 8) { const [oldest, model] = models.entries().next().value; model?.tree?.delete(); models.delete(oldest); }
            const source = checkedSource(root, file);
            const nodes = cg.getNodesInFile(file);
            const language = nodes.find(n => n.kind === 'file')?.language || nodes[0]?.language || codegraph.detectLanguage(file);
            await codegraph.loadGrammarsForLanguages([language]);
            const parser = grammars.getParser(language);
            if (!parser) {
                if (required) throw Object.assign(new Error(`SDK grammar unavailable for ${language}.`), { code: 'SDK_CAPABILITY_REQUIRED' });
                models.set(file, null); return null;
            }
            const tree = parser.parse(source);
            // Legacy code may contain recoverable ERROR nodes. Never interpret those as empty output.
            const all = [...walk(tree.rootNode)].filter(n => n.id !== tree.rootNode.id);
            const positions = new Map();
            for (const n of all) {
                const key = `${n.startPosition.row + 1}:${n.startPosition.column}`;
                const list = positions.get(key) || []; list.push(n); positions.set(key, list);
            }
            const model = { source, nodes, language, tree, all,
                declaration(node) {
                    const candidates = positions.get(`${node.startLine}:${node.startColumn || 0}`) || [];
                    let result = candidates.find(n => n.endPosition.row + 1 === node.endLine);
                    result ||= candidates.find(n => n.endPosition.row + 1 >= node.endLine);
                    if (!result) return null;
                    if (result.parent?.type === 'decorated_definition') result = result.parent;
                    if (language === 'cpp') while (result.parent?.type === 'template_declaration') result = result.parent;
                    let first = result;
                    if (language === 'rust') {
                        for (let before = result.previousNamedSibling; before; before = before.previousNamedSibling) {
                            if (comment(before)) continue;
                            if (before.type !== 'attribute_item') break;
                            first = before;
                        }
                    }
                    return { syntax: result, startIndex: first.startIndex, endIndex: result.endIndex,
                        startLine: first.startPosition.row + 1, endLine: result.endPosition.row + 1 };
                }
            };
            models.set(file, model);
            return model;
        },
        close() { for (const model of models.values()) model?.tree?.delete(); models.clear(); }
    };
}

export function topLevelBlocks(model) {
    const language = model.language;
    // These languages do not have module-executed statements outside declarations.
    if (['c', 'cpp', 'java', 'rust'].includes(language)) return [];
    const excluded = /(?:function|class|interface|struct|enum|namespace|module|trait|union|type_alias|import|using|export)_?(?:definition|declaration|item|statement)?$/;
    const names = node => [...walk(node, n => !['function_definition', 'class_definition', 'lambda'].includes(n.type))]
        .flatMap(n => n.type === 'assignment' ? bindingNames(field(n, 'left'))
            : ['variable_declarator', 'named_expression'].includes(n.type) ? bindingNames(field(n, 'name')) : []);
    return model.tree.rootNode.namedChildren.filter(n => !comment(n) && !excluded.test(n.type) && !['import_from_statement', 'import_statement', 'using_directive', 'use_declaration'].includes(n.type)
        && n.type !== 'decorated_definition' && !['package_declaration', 'extern_crate_declaration'].includes(n.type))
        .map(n => ({ startLine: n.startPosition.row + 1, endLine: n.endPosition.row + 1,
            kind: n.type, definedNames: [...new Set(names(n))] }));
}

function rustBindings(node, prefix = '') {
    if (!node) return [];
    if (node.type === 'scoped_use_list') {
        const scope = field(node, 'path')?.text || node.namedChildren[0]?.text;
        const list = field(node, 'list') || node.namedChildren.find(n => n.type === 'use_list');
        return (list?.namedChildren || []).flatMap(n => rustBindings(n, prefix + scope + '::'));
    }
    if (node.type === 'use_list') return node.namedChildren.flatMap(n => rustBindings(n, prefix));
    if (node.type === 'use_as_clause') {
        const original = field(node, 'path')?.text || node.namedChildren[0]?.text;
        return [{ importedName: original === 'self' ? prefix.replace(/::$/, '') : prefix + original,
            localName: field(node, 'alias')?.text || node.namedChildren.at(-1)?.text, isWildcard: false }];
    }
    const name = node.text;
    const full = name === 'self' ? prefix.replace(/::$/, '') : prefix + name;
    return [{ importedName: full, localName: full.endsWith('*') ? '*' : full.split('::').at(-1), isWildcard: full.endsWith('*') }];
}

export function importStatements(model, file) {
    const kinds = new Set(['import_statement', 'import_from_statement', 'import_declaration', 'using_directive', 'use_declaration', 'preproc_include']);
    return model.all.filter(n => kinds.has(n.type)).flatMap(node => {
        const statement = node.text;
        let mappings = imports.extractImportMappings(file, statement, model.language);
        if (model.language === 'rust') {
            const bindings = rustBindings(field(node, 'argument') || node.namedChildren.at(-1));
            return bindings.map(binding => ({ node, moduleSpecifier: binding.importedName, bindings: [binding] }));
        }
        if (model.language === 'csharp') {
            const alias = field(node, 'name');
            const target = node.namedChildren.filter(n => !comment(n)).at(-1);
            return [{ node, moduleSpecifier: target?.text || '', bindings: alias && alias.id !== target?.id
                ? [{ importedName: target.text, localName: alias.text, isWildcard: false }] : [] }];
        }
        if (model.language === 'java' && node.namedChildren.some(n => n.type === 'asterisk')) {
            const target = node.namedChildren.find(n => ['identifier', 'scoped_identifier'].includes(n.type));
            return [{ node, moduleSpecifier: target.text + '.*', bindings: [{ importedName: '*', localName: '*', isWildcard: true }] }];
        }
        // Side-effect imports and C/C++ includes introduce no local binding.
        if (!mappings.length) {
            const target = field(node, 'source') || field(node, 'path');
            const value = target?.text.replace(/^["'<]|["'>]$/g, '');
            return value ? [{ node, moduleSpecifier: value, bindings: [] }] : [];
        }
        const grouped = new Map();
        for (const mapping of mappings) {
            const entry = grouped.get(mapping.source) || { node, moduleSpecifier: mapping.source, bindings: [] };
            const wildcard = mapping.exportedName === '*' && (node.type === 'import_from_statement' || ['javascript', 'typescript', 'tsx', 'jsx'].includes(model.language));
            if (!['c', 'cpp'].includes(model.language)) entry.bindings.push({
                importedName: mapping.isNamespace && model.language === 'python' ? mapping.source : mapping.exportedName,
                localName: mapping.localName, isWildcard: wildcard
            });
            grouped.set(mapping.source, entry);
        }
        return [...grouped.values()];
    });
}

export function resolveImport(cg, session, model, file, entry) {
    const specifier = entry.moduleSpecifier;
    const ref = { fromNodeId: model.nodes.find(n => n.kind === 'file')?.id || '', referenceName: specifier,
        referenceKind: 'imports', filePath: file, language: model.language,
        line: entry.node.startPosition.row + 1, column: entry.node.startPosition.column };
    // Match indexed import evidence by source position, never by module-name substring.
    const ids = model.nodes.filter(n => n.kind === 'file' || n.kind === 'import').map(n => n.id);
    const evidence = cg.getOutgoingEdgesFrom(ids, ['imports']).filter(edge => edge.line === ref.line);
    const targets = cg.getNodesByIds(evidence.map(edge => edge.target));
    const paths = [...new Set([...targets.values()].map(n => n.filePath).filter(p => p !== file))];
    if (paths.length === 1) return { kind: 'project', targetFilePath: paths[0] };
    let target;
    if (['python', 'rust', 'java', 'csharp'].includes(model.language)) {
        const hit = imports.resolveViaImport(ref, session.context);
        if (hit) target = cg.getNode(hit.targetNodeId)?.filePath;
    }
    target ||= imports.resolveImportPath(specifier, file, model.language, session.context);
    if (!target && model.language === 'python') target = imports.findPythonModuleFile(specifier, session.context, file)?.filePath;
    if (!target && ['java', 'csharp'].includes(model.language)) {
        const qualified = specifier.replace(/\.\*$/, '');
        const candidates = [qualified, qualified.replace(/\.([^.]+)$/, '::$1')]
            .flatMap(name => cg.getNodesByQualifiedName(name));
        const files = [...new Set(candidates.map(n => n.filePath))];
        if (files.length === 1) target = files[0];
    }
    if (target) return { kind: 'project', targetFilePath: target.replace(/\\/g, '/') };
    // Missing relative/local imports are unresolved, not external.
    const external = model.language === 'python'
        ? !specifier.startsWith('.') && /^(?:sys|os|typing|collections|unittest|pytest|pytest_asyncio|importlib|pathlib|json|math|re|functools)(?:\.|$)/.test(specifier)
        : model.language === 'rust' ? /^(std|core|alloc|proc_macro)::/.test(specifier)
        : ['java', 'csharp'].includes(model.language) ? /^(java\.|javax\.|org\.junit\.|System(?:\.|$)|Xunit(?:\.|$)|NUnit\.|Microsoft\.VisualStudio\.TestTools\.)/.test(specifier)
        : imports.isExternalImport(specifier, model.language, session.context);
    return { kind: external ? 'external' : 'unresolved' };
}

export function syntaxTestContext(cg, session, model, node) {
    const declaration = model.declaration(node);
    if (!declaration) return {};
    const statementImports = importStatements(model, node.filePath);
    const canonical = raw => {
        const name = raw.replace(/^global::/, '');
        if (model.language === 'rust') return name;
        const separator = '.';
        const head = name.split(separator)[0];
        const local = model.nodes.some(n => n.name === head && ['function', 'class', 'struct', 'interface', 'variable', 'constant'].includes(n.kind)
            && !cg.getAncestors(n.id).some(a => ['function', 'method'].includes(a.kind))
            && (model.language !== 'python' || n.startLine < node.startLine));
        if (local) return name;
        const bindings = statementImports.flatMap(entry => entry.bindings.map(binding => ({ ...binding, module: entry.moduleSpecifier })));
        const aliases = bindings.filter(binding => binding.localName === head && !binding.isWildcard);
        if (aliases.length === 1) {
            const binding = aliases[0];
            const qualified = model.language === 'python'
                ? binding.importedName === binding.module ? binding.module : `${binding.module}.${binding.importedName}`
                : binding.importedName.includes('.') ? binding.importedName : binding.module;
            return qualified + name.slice(head.length);
        }
        if (model.language === 'csharp' && !name.includes('.')) {
            const prefixes = statementImports.filter(entry => !entry.bindings.length && !/\bstatic\b/.test(entry.node.text))
                .map(entry => `${entry.moduleSpecifier}.${name}`);
            const known = prefixes.filter(value => /^(Xunit\.|NUnit\.Framework\.|Microsoft\.VisualStudio\.TestTools\.UnitTesting\.)/.test(value));
            if (known.length === 1 && !model.nodes.some(n => n.name === name && ['class', 'struct'].includes(n.kind))) return known[0];
        }
        if (model.language === 'java' && !name.includes('.')) {
            const wildcards = statementImports.filter(entry => entry.moduleSpecifier.endsWith('.*'));
            if (wildcards.length === 1 && !model.nodes.some(n => n.name === name && n.kind === 'class')) return wildcards[0].moduleSpecifier.slice(0, -1) + name;
        }
        return name;
    };
    const syntax = declaration.syntax;
    const markers = [];
    let fixtureName;
    const marker = n => {
        let target = field(n, 'name');
        if (!target) target = n.type === 'decorator' ? n.namedChildren[0] : n.namedChildren.find(c => ['identifier', 'qualified_name', 'scoped_identifier', 'scoped_type_identifier'].includes(c.type));
        const call = target?.type === 'call' ? target : null;
        if (call) target = field(call, 'function');
        if (!target) return;
        const name = canonical(target.text);
        markers.push(name);
        if (['pytest.fixture', 'pytest_asyncio.fixture'].includes(name)) {
            const argument = field(call, 'arguments')?.namedChildren.find(n => n.type === 'keyword_argument' && field(n, 'name')?.text === 'name');
            const value = field(argument, 'value');
            fixtureName = !argument ? node.name : value?.type === 'string'
                ? value.namedChildren.find(n => n.type === 'string_content')?.text : undefined;
        }
    };
    if (model.language === 'python') syntax.namedChildren.filter(n => n.type === 'decorator').forEach(marker);
    if (['java', 'csharp'].includes(model.language)) {
        for (const n of walk(syntax, n => !['block', 'constructor_body', 'parameters', 'formal_parameters'].includes(n.type))) {
            if (['annotation', 'marker_annotation', 'attribute'].includes(n.type)) marker(n);
        }
    }
    if (model.language === 'rust') {
        for (let n = syntax.previousNamedSibling; n; n = n.previousNamedSibling) {
            if (comment(n)) continue;
            if (n.type !== 'attribute_item') break;
            const attribute = n.namedChildren[0];
            const name = attribute?.namedChildren[0]?.text;
            if (name) markers.push(name);
        }
    }
    const result = { markers };
    if (fixtureName !== undefined) result.fixtureName = fixtureName;
    const owner = cg.getAncestors(node.id).find(n => n.kind === 'class');
    if (model.language === 'python' && owner) {
        const ownerDecl = model.declaration(owner)?.syntax;
        const definition = ownerDecl?.type === 'decorated_definition' ? field(ownerDecl, 'definition') : ownerDecl;
        if (field(definition, 'superclasses')?.namedChildren.some(base =>
            ['unittest.TestCase', 'unittest.case.TestCase', 'unittest.IsolatedAsyncioTestCase'].includes(canonical(base.text)))) result.unittest = true;
    }
    return result;
}

export async function syntaxContainers(session, node) {
    const model = await session.file(node.filePath);
    const located = model.declaration(node);
    if (!located) return [];
    const result = [];
    for (let parent = located.syntax.parent; parent; parent = parent.parent) {
        if (['namespace_definition', 'namespace_declaration', 'file_scoped_namespace_declaration'].includes(parent.type)) {
            const name = field(parent, 'name')?.text;
            if (name) result.push({ name, filePath: node.filePath, kind: 'namespace',
                startLine: parent.startPosition.row + 1, endLine: parent.endPosition.row + 1 });
        }
    }
    return result;
}
