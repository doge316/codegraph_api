// Only lexical using-directives before the method are relevant. Skip comments,
// literals (including raw strings) and preprocessing lines so their text/braces
// cannot manufacture directives or alter lexical scope.
const TOKENS = /(?:u8|u|U|L)?R"([^\s()\\]{0,16})\([\s\S]*?\)\1"|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*|^[ \t]*#[^\n]*(?:\\\n[^\n]*)*|::|[A-Za-z_]\w*|[^\s]/gm;

function cppLexicalContext(source, method) {
    const lines = source.split('\n');
    const offset = lines.slice(0, method.startLine - 1).reduce((n, line) => n + line.length + 1, 0)
        + (method.startColumn || 0);
    const frames = [{ namespaces: [], imports: [] }];
    const namespaceImports = new Map();
    let statement = [];
    const remember = (namespace, name) => {
        const values = namespaceImports.get(namespace) || [];
        values.push(name);
        namespaceImports.set(namespace, values);
    };
    for (const token of source.matchAll(TOKENS)) {
        if (token.index >= offset) break;
        const text = token[0];
        if (/^(?:(?:u8|u|U|L)?R"|"|'|\/\*|\/\/|\s*#)/.test(text)) continue;
        const frame = frames.at(-1);
        if (text === '{') {
            const declaration = /^(?:inline)?namespace((?:::)?[\w:]+)?$/.exec(statement.join(''));
            const namespaces = declaration
                ? frame.namespaces.concat((declaration[1] || '').split('::').filter(Boolean))
                : frame.namespaces;
            frames.push({ namespaces, imports: [], namespaceScope: !!declaration });
            statement = [];
        } else if (text === '}') {
            if (frames.length > 1) frames.pop();
            statement = [];
        } else if (text === ';') {
            if (statement[0] === 'using' && statement[1] === 'namespace') {
                const name = statement.slice(2).join('');
                if (/^(?:::)?[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*$/.test(name)) {
                    const names = name.startsWith('::') ? [name.slice(2)] : Array.from(
                        { length: frame.namespaces.length + 1 }, (_, i) =>
                            frame.namespaces.slice(0, frame.namespaces.length - i).concat(name).join('::'));
                    frame.imports.push(...names);
                    if (frames.length === 1 || frame.namespaceScope) {
                        for (const value of names) remember(frame.namespaces.join('::'), value);
                    }
                }
            }
            statement = [];
        } else {
            statement.push(text);
        }
    }
    const active = new Set(frames.flatMap(f => f.imports));
    const namespaces = frames.at(-1).namespaces;
    for (let i = 0; i <= namespaces.length; i++) {
        for (const name of namespaceImports.get(namespaces.slice(0, i).join('::')) || []) active.add(name);
    }
    return { imports: [...active], namespaces };
}

export function cppUsingNamespaces(source, method) {
    return cppLexicalContext(source, method).imports;
}

export function cppEnclosingNamespaces(source, method) {
    const namespaces = cppLexicalContext(source, method).namespaces;
    return namespaces.map((_, i) => namespaces.slice(0, namespaces.length - i).join('::'));
}
