import type { ArchitectureGraph } from './ArchitectureGraph.ts';

const id = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, '_');
const text = (value: string) => value.replace(/"/g, '#quot;').replace(/[<>]/g, '');

/** A class diagram: services with their methods, and which service requires which. */
export const services = (graph: ArchitectureGraph): string => {
  const lines = ['classDiagram', '  direction TB'];
  const known = new Set(graph.services.map((service) => service.key));
  for (const service of graph.services) {
    lines.push(`  class ${id(service.key)}["${text(service.name)}"] {`, '    <<Service>>');
    for (const method of service.methods) lines.push(`    +${text(method.name)}()`);
    lines.push('  }');
  }
  for (const service of graph.services) {
    for (const required of service.requires) {
      if (known.has(required)) lines.push(`  ${id(service.key)} ..> ${id(required)} : requires`);
    }
  }
  return lines.join('\n');
};

/** A flowchart: each layer, the layers it is built from, and the services it provides. */
export const layers = (graph: ArchitectureGraph): string => {
  const lines = ['flowchart TB'];
  for (const service of graph.services) {
    lines.push(`  ${id(`service_${service.key}`)}["${text(service.name)}"]`);
  }
  for (const layer of graph.layers) {
    const node = id(`layer_${layer.id}`);
    lines.push(`  ${node}{{"${text(layer.id)}"}}`);
    for (const used of layer.uses) lines.push(`  ${node} --> ${id(`layer_${used}`)}`);
    for (const key of layer.provides) {
      if (graph.services.some((service) => service.key === key)) {
        lines.push(`  ${node} -. provides .-> ${id(`service_${key}`)}`);
      }
    }
  }
  return lines.join('\n');
};
