import fs from 'node:fs/promises';
import path from 'node:path';

// These are generated/dependency directories, not repository source inputs.
const SKIP_DIRECTORIES = new Set([
    '.git', '.codegraph', 'node_modules', '.venv', 'venv', '__pycache__'
]);

export function normalizeLanguages(language, codegraph) {
    if (language === undefined || language === null) {
        return null;
    }
    const values = Array.isArray(language) ? language : [language];
    if (values.length === 0) {
        throw new Error('language must be null, a language name, or a non-empty array.');
    }
    const supported = codegraph.getSupportedLanguages();
    const languages = [];
    for (const value of values) {
        if (typeof value !== 'string' || !supported.includes(value)) {
            throw new Error('Unsupported language: ' + String(value));
        }
        if (!languages.includes(value)) {
            languages.push(value);
        }
    }
    return languages;
}

/** Discover candidates; SDK sync still applies its gitignore/exclude scope. */
export async function collectLanguageFiles(projectRoot, languages, codegraph) {
    const selected = [];
    let overrides = {};
    try {
        const config = JSON.parse(await fs.readFile(path.join(projectRoot, 'codegraph.json'), 'utf8'));
        overrides = config.extensions || {};
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
    }
    const pending = [''];
    while (pending.length > 0) {
        const directory = pending.pop();
        const entries = await fs.readdir(path.join(projectRoot, directory), { withFileTypes: true });
        for (const entry of entries) {
            const relativePath = directory ? directory + '/' + entry.name : entry.name;
            if (entry.isDirectory() && !SKIP_DIRECTORIES.has(entry.name)) {
                pending.push(relativePath);
            } else if (entry.isFile()) {
                const extension = path.posix.extname(relativePath).toLowerCase();
                // SDK .h classification is content-sensitive; passing only the
                // path incorrectly excludes C++ classes from a cpp-only scope.
                const headerSource = extension === '.h' && !Object.hasOwn(overrides, '.h')
                    ? await fs.readFile(path.join(projectRoot, relativePath), 'utf8') : undefined;
                const language = extension === '.hh' && !Object.hasOwn(overrides, '.hh')
                    ? 'cpp'
                    : codegraph.detectLanguage(relativePath, headerSource, overrides, projectRoot);
                if (languages.includes(language)) {
                    selected.push(relativePath);
                }
            }
        }
    }
    return selected.sort();
}
