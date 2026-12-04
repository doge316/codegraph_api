import codegraph from '@colbymchenry/codegraph';

// Listing a symbol and reading its content have separate kind restrictions.
// Every symbol emitted by a graph query must participate in key disambiguation.
const KINDS = new Set(codegraph.NODE_KINDS);
const identity = node => JSON.stringify([node.name,node.filePath,node.startLine]);
export function createKeyMapper(nodes) {
    const groups = new Map();
    for (const node of nodes) if(KINDS.has(node.kind)) {
        const id=identity(node);const ids=groups.get(id)||new Set();ids.add(node.id);groups.set(id,ids);
    }
    return node => ({name:node.name,filePath:node.filePath,startLine:node.startLine,
        ...(groups.get(identity(node))?.size>1?{symbolId:node.id}:{})});
}
export function sdkKeyMapper(cg) { return createKeyMapper([...KINDS].flatMap(kind=>cg.getNodesByKind(kind))); }
