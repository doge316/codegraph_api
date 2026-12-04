// Annotation lookup concerns types. Static imports of assertion methods cannot
// introduce a JUnit annotation; unrelated package wildcards are not ambiguity
// unless the index actually contains another type with this name.
const JUNIT_ANNOTATIONS = new Map([
    ['org.junit', new Set(['Test', 'Before', 'After', 'BeforeClass', 'AfterClass', 'Ignore'])],
    ['org.junit.jupiter.api', new Set(['Test', 'BeforeEach', 'AfterEach', 'BeforeAll', 'AfterAll',
        'RepeatedTest', 'TestFactory', 'TestTemplate', 'Nested', 'Disabled'])],
    ['org.junit.jupiter.params', new Set(['ParameterizedTest'])]
]);

export function javaAnnotationNames(name, declarations, cg) {
    if (name.includes('.')) return [name];
    const explicit = [...new Set(declarations.filter(entry => !entry.moduleSpecifier.endsWith('.*')
        && entry.moduleSpecifier.split('.').at(-1) === name).map(entry => entry.moduleSpecifier))];
    if (explicit.length) return explicit.length === 1 ? explicit : [];
    const packages = [...new Set(declarations.filter(entry => !entry.isStatic && entry.moduleSpecifier.endsWith('.*'))
        .map(entry => entry.moduleSpecifier.slice(0, -2)))];
    const candidates = new Set();
    for (const pkg of packages) {
        if (JUNIT_ANNOTATIONS.get(pkg)?.has(name)) candidates.add(`${pkg}.${name}`);
        for (const node of cg?.getNodesByName?.(name) || []) {
            if (!['class', 'interface'].includes(node.kind) || node.language !== 'java') continue;
            if ([`${pkg}::${name}`, `${pkg}.${name}`].includes(node.qualifiedName)) candidates.add(`${pkg}.${name}`);
        }
    }
    return candidates.size === 1 ? [...candidates] : [];
}
