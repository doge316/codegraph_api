// Framework identity never changes the SDK symbol name or lookup key.
export function googleTestIdentity(node, source = '') {
    if (node.language !== 'cpp' || !['function', 'method'].includes(node.kind)) return null;
    const clean = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,
        value => value.replace(/[^\n]/g, ' '));
    const declaration = /^\s*(TEST|TEST_F|TEST_P|TYPED_TEST|TYPED_TEST_P)\s*\(\s*([A-Za-z_]\w*)\s*,\s*([A-Za-z_]\w*)\s*\)/.exec(clean);
    return declaration ? {
        framework: 'googletest', role: 'case', macro: declaration[1],
        suite: declaration[2], name: declaration[3], displayName: `${declaration[2]}.${declaration[3]}`
    } : null;
}
