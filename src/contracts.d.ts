import type { Node, Edge, IndexResult, SyncResult } from '@colbymchenry/codegraph';

/** Read a whole file by its project-relative path. */
export interface FileSelector {
    kind: 'file';
    filePath: string;
}

/** Exact symbol lookup; paths are project-relative and lines are 1-indexed. */
export interface NodeKey {
    symbolId?: string;
    name: string;
    filePath: string;
    startLine: number;
}

export interface TestIdentity {
    framework: 'googletest' | 'pytest' | 'unittest' | 'junit' | 'xunit' | 'nunit' | 'mstest' | 'rust';
    role: 'case' | 'fixture' | 'hook';
    macro?: string;
    suite: string | null;
    name: string;
    displayName: string;
}

export interface FunctionEntry extends NodeKey {
    testIdentity?: TestIdentity;
}

export interface InitializeOptions {
    /** Omit or pass null for all SDK-supported languages. */
    language?: string | string[] | null;
}

export interface CallResult {
    entry: NodeKey;
    /** Direct callees only (functions/methods), excluding entry; each appears once. */
    functions: NodeKey[];
    /** Resolved decorators applied to entry (functions or types), excluding decorators of callees. */
    decorators: NodeKey[];
    /** Types directly instantiated by entry, deduplicated; no recursive expansion. */
    instantiates: NodeKey[];
    /** Directly referenced non-function symbols, excluding entry. */
    references: NodeKey[];
    /** Direct calls, decorates, instantiates and references edges, including self-recursive calls. */
    edges: Edge[];
}

export interface TypeContextResult {
    key: NodeKey;
    members: { key: NodeKey; node: Node }[];
    initializers: { key: NodeKey; node: Node; edge: Edge }[];
    bases: { key: NodeKey; node: Node }[];
    bindings: { key: NodeKey; node: Node; reference: object }[];
    unresolved: object[];
    edges: Edge[];
}

export interface ContentResult {
    testIdentity?: TestIdentity;
    node: Node | null;
    filePath: string;
    /** C++ types and C# partial types join indexed declarations/implementations; node/filePath still identify the input. */
    source: string;
    /** Present for symbol content, absent for a whole-file selector. */
    spans?: SourceSpan[];
}

export interface SourceSpan {
    filePath: string;
    startLine: number;
    endLine: number;
}

export interface ContainerEntry extends NodeKey {
    kind: string;
    endLine?: number;
}

export interface LocationResult {
    key: NodeKey;
    filePath: string;
    /** Nearest enclosing class, struct, or interface recorded by the SDK; null if none is found. */
    container: NodeKey | null;
    /** All enclosing types/namespaces, ordered from inner to outer. */
    containers: ContainerEntry[];
    /** GoogleTest fixture found through indexed scope and import relationships. */
    fixture?: NodeKey;
}

export interface ImportBinding {
    importedName: string;
    localName: string;
    isWildcard: boolean;
    /** Source of this binding; bindings in one statement may come from different files. */
    resolution?: ImportResolution;
}

export type ImportResolution =
    | { kind: 'project'; targetFilePath: string; targetFilePaths?: never }
    | { kind: 'project'; targetFilePath?: never; targetFilePaths: string[] }
    | { kind: 'external'; targetFilePath?: never; targetFilePaths?: never }
    | { kind: 'unresolved'; targetFilePath?: never; targetFilePaths?: string[] };

export interface ImportEntry {
    startLine: number;
    endLine: number;
    source: string;
    moduleSpecifier: string;
    bindings: ImportBinding[];
    /** A single common target uses targetFilePath; multiple targets use targetFilePaths. */
    resolution: ImportResolution;
}

export interface FileImportsResult {
    filePath: string;
    imports: ImportEntry[];
}

export interface FileSymbolEntry {
    key: NodeKey;
    kind: string;
    qualifiedName: string;
    startLine: number;
    endLine: number;
    container: NodeKey | null;
}

export interface TopLevelBlock {
    startLine: number;
    endLine: number;
    kind: string;
    definedNames: string[];
}

export interface FileSymbolsResult {
    filePath: string;
    symbols: FileSymbolEntry[];
    topLevelBlocks: TopLevelBlock[];
}

export interface DependencyResult<TEntry, TDependency> {
    entry: TEntry;
    dependencies: TDependency[];
    /** Python base-name source definitions; these are dependencies, not resolved runtime classes. */
    bindings?: { key: NodeKey; reference: object }[];
}

export declare class CodeGraphRepository {
    constructor(projectRoot: string);
    /** Create the index; omit options.language to index all supported languages. */
    initialize(options?: InitializeOptions): Promise<IndexResult | SyncResult>;
    /** Uses the SDK's native sync, preserving the language selection. */
    sync(): Promise<SyncResult>;
    /** Read direct calls from the cached dependency graph; key identifies one function or method. */
    getCallees(key: NodeKey): Promise<CallResult>;
    /** Read a symbol or file; C++ type implementations and matching C# partial parts are assembled on each call. */
    getContent(input: NodeKey | FileSelector): Promise<ContentResult>;
    /** Returns keys for both functions and methods. */
    getAllFunctions(): Promise<FunctionEntry[]>;
    /** Structured imports from the existing SDK parser and import resolver. */
    getFileImports(filePath: string): Promise<FileImportsResult>;
    /** Indexed file symbols plus local syntax ranges and top-level statements. */
    getFileSymbols(filePath: string): Promise<FileSymbolsResult>;
    getTypeContext(key: NodeKey): Promise<TypeContextResult>;
    /** Find the file and nearest enclosing type of exactly one function or method. */
    getLocation(key: NodeKey): Promise<LocationResult>;
    /** Read precomputed class/file dependencies; class ownership uses SDK containment only. */
    getDependencies(level: 'class', input: NodeKey): Promise<DependencyResult<NodeKey, NodeKey>>;
    getDependencies(level: 'file', input: FileSelector): Promise<DependencyResult<FileSelector, FileSelector>>;
}

export function createRepository(projectRoot: string): CodeGraphRepository;
