import { sdkKeyMapper } from './symbol-key.js';
const TYPES = new Set(['class', 'struct', 'interface']);

/** SDK containment/hierarchy facts, never speculative calls to all members. */
export function getTypeContext(cg, node) {
    if (!TYPES.has(node.kind)) {
        const error = new Error('Type context requires a class, struct or interface.');
        error.code = 'INVALID_SELECTOR';
        throw error;
    }
    const key = sdkKeyMapper(cg);
    const hierarchy = cg.getTypeHierarchy(node.id);
    const visited = new Set([node.id]);
    const pending = [node.id];
    const bases = [];
    const edges = [];
    while (pending.length) {
        const current = pending.shift();
        for (const edge of hierarchy.edges.filter(e => e.source === current && ['extends', 'implements'].includes(e.kind))) {
            if (visited.has(edge.target)) continue;
            const base = hierarchy.nodes.get(edge.target);
            if (!base || ![...TYPES, 'variable', 'constant', 'type_alias'].includes(base.kind)) continue;
            visited.add(base.id);
            edges.push(edge);
            bases.push({ key: key(base), node: base });
            pending.push(base.id);
        }
    }
    const members = cg.getChildren(node.id).filter(n => ['function', 'method', 'class', 'struct', 'interface'].includes(n.kind))
        .map(n => ({ key: key(n), node: n }));
    // Python class-body field/decorator expressions execute when the type is
    // defined. The SDK attributes these references to the type itself.
    const initializerEdges = cg.getOutgoingEdgesFrom([node.id], ['calls', 'instantiates', 'decorates']);
    const initializerNodes = cg.getNodesByIds(initializerEdges.map(edge => edge.target));
    const initializers = initializerEdges
        .map(edge => ({ edge, node: initializerNodes.get(edge.target) }))
        .filter(item => item.node && item.node.id !== node.id)
        .map(item => ({ ...item, key: key(item.node) }));
    const unresolved = cg.getUnresolvedReferencesFrom(node.id).filter(r => ['extends', 'implements'].includes(r.referenceKind));
    const bindings = [];
    // A Python dynamic class is often stored as a variable. Preserve its source
    // binding as evidence, never relabel it as a statically resolved type edge.
    if (node.language === 'python') {
        const bindingEdges = cg.getOutgoingEdgesFrom([node.id], ['references'])
            .filter(edge => edge.metadata?.pythonRelation === 'base-binding');
        const targets = cg.getNodesByIds(bindingEdges.map(edge => edge.target));
        for (const edge of bindingEdges) {
            const target = targets.get(edge.target);
            if (target) bindings.push({ key: key(target), node: target, reference: {
                referenceName: edge.metadata.refName.split(':').slice(3).join(':'),
                referenceKind: 'extends', line: edge.line, column: edge.column
            } });
        }
    }
    return { key: key(node), members, initializers, bases, edges, bindings, unresolved };
}
