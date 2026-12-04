import path from 'node:path';
import { javaAnnotationNames } from './java-annotations.js';
import { googleTestIdentity } from './gtest-identity.js';

export { googleTestIdentity } from './gtest-identity.js';

const JUNIT_CASES = new Set(['Test', 'ParameterizedTest', 'RepeatedTest', 'TestFactory', 'TestTemplate']);
const JUNIT_HOOKS = new Set(['Before', 'After', 'BeforeClass', 'AfterClass', 'BeforeEach', 'AfterEach', 'BeforeAll', 'AfterAll']);
const UNITTEST_HOOKS = new Set(['setUp', 'tearDown', 'setUpClass', 'tearDownClass', 'asyncSetUp', 'asyncTearDown']);
const PYTEST_HOOKS = new Set(['setup_method', 'teardown_method', 'setup_class', 'teardown_class', 'setup_function', 'teardown_function', 'setup_module', 'teardown_module']);
const CSHARP_ROLES = new Map([
    ['Xunit.Fact', ['xunit', 'case']], ['Xunit.Theory', ['xunit', 'case']],
    ...['Test', 'TestCase', 'TestCaseSource', 'Theory'].map(name => [`NUnit.Framework.${name}`, ['nunit', 'case']]),
    ...['SetUp', 'TearDown', 'OneTimeSetUp', 'OneTimeTearDown'].map(name => [`NUnit.Framework.${name}`, ['nunit', 'hook']]),
    ...['TestMethod', 'DataTestMethod'].map(name => [`Microsoft.VisualStudio.TestTools.UnitTesting.${name}`, ['mstest', 'case']]),
    ...['TestInitialize', 'TestCleanup', 'ClassInitialize', 'ClassCleanup', 'AssemblyInitialize', 'AssemblyCleanup']
        .map(name => [`Microsoft.VisualStudio.TestTools.UnitTesting.${name}`, ['mstest', 'hook']])
]);

function identity(node, framework, role, suite, name = node.name) {
    return { framework, role, suite, name, displayName: suite ? `${suite}.${name}` : name };
}

/** Classification uses SDK markers and ancestry, never scans function bodies. */
export function testIdentity(node, source = '', context = {}) {
    if (!['function', 'method'].includes(node.kind)) return null;
    if (node.language === 'cpp') return googleTestIdentity(node, source);
    const { markers = [], suite = null } = context;
    if (node.language === 'java') {
        for (const name of markers) {
            if (!/^org\.junit\.(?:jupiter\.(?:api|params)\.)?\w+$/.test(name)) continue;
            const short = name.split('.').at(-1);
            if (JUNIT_CASES.has(short)) return identity(node, 'junit', 'case', suite);
            if (JUNIT_HOOKS.has(short)) return identity(node, 'junit', 'hook', suite);
        }
    } else if (node.language === 'csharp') {
        for (const name of markers) {
            const role = CSHARP_ROLES.get(name.replace(/Attribute$/, ''));
            if (role) return identity(node, ...role, suite);
        }
    } else if (node.language === 'rust') {
        if (markers.some(name => name === 'test' || name === 'tokio::test')) {
            return identity(node, 'rust', 'case', suite);
        }
    } else if (node.language === 'python') {
        if (context.unittest) {
            if (UNITTEST_HOOKS.has(node.name)) return identity(node, 'unittest', 'hook', suite);
            if (node.name.startsWith('test')) return identity(node, 'unittest', 'case', suite);
            return null;
        }
        if (markers.includes('pytest.fixture') || markers.includes('pytest_asyncio.fixture')) {
            // A bare decorator reference cannot distinguish the function name
            // from a custom injection name. Require the SDK's argument evidence.
            return typeof context.fixtureName === 'string'
                ? identity(node, 'pytest', 'fixture', suite, context.fixtureName) : null;
        }
        if (context.pytestCollected) {
            if (PYTEST_HOOKS.has(node.name)) return identity(node, 'pytest', 'hook', suite);
            if (node.name.startsWith('test')) return identity(node, 'pytest', 'case', suite);
        }
    }
    return null;
}

/** Query-local caches reuse indexed nodes, imports, unresolved refs and resolved edges. */
export function createTestIdentityResolver(cg) {
    const files = new Map();
    const refs = new Map();
    const bases = new Map();
    const nodesFor = file => {
        if (!files.has(file)) files.set(file, cg.getNodesInFile?.(file) || []);
        return files.get(file);
    };
    const references = node => {
        if (!refs.has(node.id)) {
            const unresolved = cg.getUnresolvedReferencesFrom?.(node.id) || [];
            const resolved = (cg.getOutgoingEdges?.(node.id) || []).map(edge => ({
                referenceKind: edge.kind, referenceName: edge.metadata?.refName,
                target: cg.getNode?.(edge.target)
            }));
            refs.set(node.id, [...unresolved, ...resolved]);
        }
        return refs.get(node.id);
    };
    const qualifiedNames = (node, name) => {
        if (typeof name !== 'string') return [];
        name = name.replace(/^@|^#\[|\]$/g, '').replace(/\(.*$/s, '').trim().replace(/^global::/, '');
        const imports = nodesFor(node.filePath).filter(n => n.kind === 'import');
        const locals = nodesFor(node.filePath).filter(n => ['class', 'interface', 'struct', 'function', 'variable', 'constant'].includes(n.kind));
        if (locals.some(n => n.name === name.split('.')[0])) return [];
        if (node.language === 'java') {
            if (name.includes('.')) return [name];
            const direct = imports.filter(n => n.name.endsWith(`.${name}`));
            if (direct.length) {
                const names = [...new Set(direct.map(n => n.name))];
                return names.length === 1 ? names : [];
            }
            return javaAnnotationNames(name, imports.map(n => ({
                moduleSpecifier: /\.\*\s*;\s*$/.test(n.signature || '') ? `${n.name.replace(/\.\*$/, '')}.*` : n.name,
                isStatic: /\bimport\s+static\b/.test(n.signature || '')
            })), cg);
        }
        if (node.language === 'csharp') {
            if (name.includes('.')) return [name];
            // An alias/static using does not import all namespace members.
            return imports.filter(n => !/[=]|\bstatic\b/.test(n.signature || ''))
                .map(n => `${n.name}.${name}`);
        }
        // Python aliases/fixture arguments require structured SDK import/marker metadata.
        // Recognize only unaliased SDK-anchored import forms here.
        if (node.language === 'python') {
            const root = name.split('.')[0];
            if (name.includes('.') && imports.some(n => n.name === root && n.signature?.trim() === `import ${root}`)) return [name];
            return imports.filter(n => n.signature?.trim() === `from ${n.name} import ${name}`)
                .map(n => `${n.name}.${name}`);
        }
        return [name];
    };
    const isUnittest = (type, seen = new Set()) => {
        if (bases.has(type.id)) return bases.get(type.id);
        if (seen.has(type.id)) return false;
        seen.add(type.id);
        const result = references(type).filter(ref => ref.referenceKind === 'extends').some(ref =>
            ref.target ? isUnittest(ref.target, new Set(seen))
                : qualifiedNames(type, ref.referenceName).some(name => ['unittest.TestCase', 'unittest.case.TestCase', 'unittest.IsolatedAsyncioTestCase'].includes(name)));
        bases.set(type.id, result);
        return result;
    };
    return (node, source = `${node.name}${node.signature || ''}`, syntax = {}) => {
        if (!['function', 'method'].includes(node.kind)) return null;
        if (node.language === 'cpp') return googleTestIdentity(node, source);
        if (!['python', 'java', 'csharp', 'rust'].includes(node.language)) return null;
        const ancestors = cg.getAncestors?.(node.id) || [];
        const type = ancestors.find(n => ['class', 'struct', 'interface'].includes(n.kind));
        const rawMarkers = [...(node.decorators || []), ...references(node)
            .filter(ref => ref.referenceKind === 'decorates')
            .map(ref => ref.target?.qualifiedName || ref.referenceName)].filter(name => typeof name === 'string');
        const markers = [...new Set(syntax.markersVerified ? syntax.markers
            : [...rawMarkers.flatMap(name => qualifiedNames(node, name)), ...(syntax.markers || [])])];
        const filename = path.posix.basename(node.filePath);
        const pytestFile = /^(?:test_.*|.*_test)\.py$/.test(filename);
        const pytestClass = !type || /^Test/.test(type.name) && !nodesFor(type.filePath).some(n =>
            ['__init__', '__new__'].includes(n.name) && (cg.getAncestors?.(n.id) || []).some(a => a.id === type.id));
        const nestedCallable = ancestors.some(a => ['function', 'method'].includes(a.kind));
        return testIdentity(node, source, {
            ...syntax, markers, suite: type?.qualifiedName || type?.name || null,
            unittest: node.language === 'python' && node.kind === 'method' && !nestedCallable && type ? (syntax.unittest || isUnittest(type)) : false,
            pytestCollected: pytestFile && pytestClass && !nestedCallable && (!type ? node.kind === 'function' : node.kind === 'method')
        });
    };
}
