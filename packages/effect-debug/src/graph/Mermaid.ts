import type { ArchitectureGraph } from './ArchitectureGraph.ts';

const id = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, '_');
const text = (value: string) => value.replace(/"/g, '#quot;').replace(/[<>]/g, '');

/** A class diagram: services with their methods, and which service uses which. */
export const services = (graph: ArchitectureGraph): string => {
  const lines = ['classDiagram', '  direction TB'];
  for (const service of graph.services) {
    lines.push(`  class ${id(service.name)} {`, '    <<Service>>');
    for (const method of service.methods) lines.push(`    +${text(method.name)}()`);
    lines.push('  }');
  }
  const relations = new Set<string>();
  for (const edge of graph.edges) {
    const relation = `${edge.sourceService}:${edge.targetService}`;
    if (relations.has(relation)) continue;
    relations.add(relation);
    lines.push(`  ${id(edge.sourceService)} ..> ${id(edge.targetService)} : uses`);
  }
  return lines.join('\n');
};

/** A flowchart: layer roots, the services they provide, and what each service requires. */
export const layers = (graph: ArchitectureGraph): string => {
  const lines = ['flowchart TB'];
  for (const root of graph.layerRoots) {
    lines.push(`  ${id(`layer_${root.id}`)}{{"${text(root.name)}"}}`);
    for (const service of root.services) {
      lines.push(`  ${id(`layer_${root.id}`)} --> ${id(service)}`);
    }
  }
  for (const service of graph.services) {
    lines.push(`  ${id(service.name)}["${text(service.name)}"]`);
  }
  for (const edge of graph.edges) {
    if (edge.kind === 'requires') lines.push(`  ${id(edge.from)} -. requires .-> ${id(edge.to)}`);
  }
  return lines.join('\n');
};
