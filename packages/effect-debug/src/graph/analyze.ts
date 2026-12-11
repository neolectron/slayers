import path from 'node:path';
import {
  isArrowFunction,
  isBlock,
  isCallExpression,
  isClassDeclaration,
  isExportDeclaration,
  isFunctionExpression,
  isIdentifier,
  isMethodDeclaration,
  isMethodSignatureDeclaration,
  isNamedExports,
  isNoSubstitutionTemplateLiteral,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertySignatureDeclaration,
  isReturnStatement,
  isShorthandPropertyAssignment,
  isStringLiteral,
  isTypeLiteralNode,
  isVariableDeclaration,
  isVariableStatement,
  SyntaxKind,
  type ArrowFunction,
  type CallExpression,
  type FunctionExpression,
  type MethodDeclaration,
  type Node,
  type ObjectLiteralExpression,
  type SourceFile,
  type VariableDeclaration,
} from 'typescript/unstable/ast';
import type {
  ArchitectureEdge,
  ArchitectureGraph,
  ArchitectureLayerRoot,
  ArchitectureMethod,
  ArchitectureProgram,
  ArchitectureService,
  ArchitectureUseCase,
  SourceLocation,
} from './ArchitectureGraph.ts';

/** How files and services are classified. Both map a name suffix to a group. */
export interface Conventions {
  /**
   * File name suffix → program group. Exported `Effect.fn`s in files whose group is `usecase`
   * become use cases; other named spans take the group of their file, or `other`.
   */
  readonly groups: Readonly<Record<string, string>>;
  /** Service class name suffix → service kind. Services matching none are `context`. */
  readonly kinds: Readonly<Record<string, string>>;
}

export const defaultConventions: Conventions = {
  groups: {
    '.usecases.ts': 'usecase',
    '.service.ts': 'service',
    '.repo.ts': 'repository',
    '.repository.ts': 'repository',
    '.adapter.ts': 'adapter',
    '.authorization.ts': 'authorization',
    '.http.ts': 'http',
    '.layer.ts': 'infrastructure',
  },
  kinds: {
    Repository: 'repository',
    Adapter: 'adapter',
    Service: 'service',
  },
};

export interface AnalyzeInput {
  readonly sourceFiles: ReadonlyArray<SourceFile>;
  /** Directory `file` paths are relative to. */
  readonly projectRoot: string;
  /** Directory whose first-level subdirectories are the domains. */
  readonly sourceRoot: string;
  readonly conventions: Conventions;
}

type FunctionNode = ArrowFunction | FunctionExpression | MethodDeclaration;

interface MutableService extends Omit<ArchitectureService, 'methods' | 'dependencies'> {
  methods: Array<ArchitectureMethod>;
  dependencies: Array<string>;
}

const descendants = (node: Node): Array<Node> => {
  const result: Array<Node> = [];
  const visit = (child: Node): undefined => {
    result.push(child);
    child.forEachChild(visit);
    return undefined;
  };
  node.forEachChild(visit);
  return result;
};

const descendantsWhere = <T extends Node>(node: Node, guard: (node: Node) => node is T) =>
  descendants(node).filter(guard);

const isFunctionNode = (node: Node): node is FunctionNode =>
  isArrowFunction(node) || isFunctionExpression(node) || isMethodDeclaration(node);

const literalText = (node: Node | undefined): string | null =>
  node && (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) ? node.text : null;

const sortedByLength = (names: Iterable<string>) =>
  [...names].toSorted((left, right) => right.length - left.length);

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const byName = <T extends { readonly name: string }>(left: T, right: T) =>
  left.name.localeCompare(right.name);

const bySpanName = <T extends { readonly spanName: string }>(left: T, right: T) =>
  left.spanName.localeCompare(right.spanName);

/** Names a file exports with `export { name }`. */
const exportedNames = (sourceFile: SourceFile) =>
  new Set(
    sourceFile.statements.flatMap((statement) =>
      isExportDeclaration(statement) &&
      !statement.moduleSpecifier &&
      statement.exportClause &&
      isNamedExports(statement.exportClause)
        ? statement.exportClause.elements.map((element) =>
            (element.propertyName ?? element.name).getText(),
          )
        : [],
    ),
  );

const isExported = (declaration: VariableDeclaration, names: ReadonlySet<string>) => {
  const statement = declaration.parent?.parent;
  return (
    (statement !== undefined &&
      isVariableStatement(statement) &&
      (statement.modifiers?.some((modifier) => modifier.kind === SyntaxKind.ExportKeyword) ??
        false)) ||
    names.has(declaration.name.getText())
  );
};

const topLevelVariables = (sourceFile: SourceFile) =>
  sourceFile.statements.flatMap((statement) =>
    isVariableStatement(statement) ? [...statement.declarationList.declarations] : [],
  );

const variableNamed = (scope: Node, name: string) =>
  descendantsWhere(scope, isVariableDeclaration).find(
    (declaration) => declaration.name.getText() === name,
  );

const resolveObjectLiteral = (
  expression: Node | undefined,
  scope: Node,
): ObjectLiteralExpression | null => {
  if (!expression) return null;
  if (isObjectLiteralExpression(expression)) return expression;
  if (isParenthesizedExpression(expression)) {
    return resolveObjectLiteral(expression.expression, scope);
  }
  if (isCallExpression(expression)) {
    for (const argument of expression.arguments) {
      const object = resolveObjectLiteral(argument, scope);
      if (object) return object;
    }
  }
  if (isIdentifier(expression)) {
    return resolveObjectLiteral(variableNamed(scope, expression.text)?.initializer, scope);
  }
  return null;
};

/** The object a service factory returns: its implementation. */
const findReturnedObject = (factory: FunctionNode): ObjectLiteralExpression | null => {
  const body = factory.body;
  if (!body) return null;
  if (isObjectLiteralExpression(body)) return body;
  if (!isBlock(body)) return null;
  for (const statement of body.statements) {
    if (!isReturnStatement(statement)) continue;
    const object = resolveObjectLiteral(statement.expression, factory);
    if (object) return object;
  }
  return null;
};

const findFactoryFunction = (expression: Node | undefined): FunctionNode | null => {
  if (!expression) return null;
  const candidates = [
    ...(isArrowFunction(expression) || isFunctionExpression(expression) ? [expression] : []),
    ...descendants(expression).filter(
      (node): node is ArrowFunction | FunctionExpression =>
        isArrowFunction(node) || isFunctionExpression(node),
    ),
  ];
  return candidates.find((candidate) => findReturnedObject(candidate)) ?? candidates[0] ?? null;
};

const findEffectFunction = (implementation: Node | undefined): FunctionNode | null => {
  if (!implementation) return null;
  if (isFunctionNode(implementation)) return implementation;
  return descendants(implementation).find(isFunctionNode) ?? null;
};

/** The first literal passed to `*.fn(...)` or `*.withSpan(...)` in `node`. */
const findSpanName = (node: Node | undefined): string | null => {
  if (!node) return null;
  const calls: Array<CallExpression> = [
    ...(isCallExpression(node) ? [node] : []),
    ...descendantsWhere(node, isCallExpression),
  ];
  for (const call of calls) {
    const callee = call.expression;
    if (!isPropertyAccessExpression(callee)) continue;
    const name = callee.name.getText();
    if (name !== 'fn' && name !== 'withSpan') continue;
    const spanName = literalText(call.arguments[0]);
    if (spanName) return spanName;
  }
  return null;
};

const propertyName = (node: Node): string | null =>
  isPropertyAssignment(node) ||
  isShorthandPropertyAssignment(node) ||
  isMethodDeclaration(node) ||
  isPropertySignatureDeclaration(node) ||
  isMethodSignatureDeclaration(node)
    ? node.name.getText()
    : null;

const methodImplementation = (property: Node, factory: Node): Node | null => {
  if (isPropertyAssignment(property)) return property.initializer;
  if (isShorthandPropertyAssignment(property)) {
    return variableNamed(factory, property.name.getText())?.initializer ?? null;
  }
  if (isMethodDeclaration(property)) return property;
  return null;
};

const propertyAccessPath = (node: Node) => {
  const properties: Array<string> = [];
  let expression = node;
  while (isPropertyAccessExpression(expression)) {
    properties.unshift(expression.name.getText());
    expression = expression.expression;
  }
  return { root: isIdentifier(expression) ? expression.text : null, properties };
};

export const analyze = ({
  sourceFiles,
  projectRoot,
  sourceRoot,
  conventions,
}: AnalyzeInput): ArchitectureGraph => {
  const location = (node: Node): SourceLocation => {
    const sourceFile = node.getSourceFile();
    return {
      file: path.relative(projectRoot, sourceFile.fileName).split(path.sep).join('/'),
      line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
    };
  };
  const domainOf = (sourceFile: SourceFile) => {
    const segments = path.relative(sourceRoot, sourceFile.fileName).split(path.sep);
    return segments.length > 1 && segments[0] ? segments[0] : 'application';
  };
  const groupSuffixes = sortedByLength(Object.keys(conventions.groups));
  const groupOf = (sourceFile: SourceFile) => {
    const fileName = path.basename(sourceFile.fileName);
    const suffix = groupSuffixes.find((candidate) => fileName.endsWith(candidate));
    return suffix ? (conventions.groups[suffix] ?? 'other') : 'other';
  };
  const kindSuffixes = sortedByLength(Object.keys(conventions.kinds));
  const kindOf = (name: string) => {
    const suffix = kindSuffixes.find((candidate) => name.endsWith(candidate));
    return suffix ? (conventions.kinds[suffix] ?? 'context') : 'context';
  };

  // 1. Services: classes extending `Context.Service`, their shape and their `make`.
  const services = new Map<string, MutableService>();
  const factories = new Map<string, FunctionNode>();
  for (const sourceFile of sourceFiles) {
    for (const declaration of sourceFile.statements) {
      if (!isClassDeclaration(declaration) || !declaration.name) continue;
      const heritage = declaration.heritageClauses
        ?.find((clause) => clause.token === SyntaxKind.ExtendsKeyword)
        ?.types.at(0);
      if (!heritage?.getText().includes('Context.Service')) continue;
      const name = declaration.name.text;
      const heritageNodes = descendants(heritage);
      const service: MutableService = {
        id: name,
        name,
        kind: kindOf(name),
        key: heritageNodes.map(literalText).find((value) => value?.includes('/') ?? false) ?? name,
        domain: domainOf(sourceFile),
        ...location(declaration),
        methods: [],
        dependencies: [],
      };
      const shape = heritageNodes.find(isTypeLiteralNode);
      for (const member of shape?.members ?? []) {
        const methodName = propertyName(member);
        if (!methodName || !member.getText().includes('Effect<')) continue;
        service.methods.push({
          id: `${name}.${methodName}`,
          name: methodName,
          spanName: `${name}.${methodName}`,
          ...location(member),
        });
      }
      const make = heritageNodes
        .filter(isObjectLiteralExpression)
        .flatMap((object) =>
          object.properties.filter((property) => propertyName(property) === 'make'),
        )
        .at(0);
      if (make && isPropertyAssignment(make)) {
        const factory = findFactoryFunction(make.initializer);
        if (factory) factories.set(name, factory);
      }
      services.set(name, service);
    }
  }

  const serviceNames = sortedByLength(services.keys());
  const servicePatterns = serviceNames.map(
    (name) => [name, new RegExp(`\\b${escapeRegExp(name)}\\b`)] as const,
  );
  const findServiceName = (text: string) =>
    servicePatterns.find(([, pattern]) => pattern.test(text))?.[0] ?? null;

  /** Local variables bound with `yield*` to a service: `const orders = yield* Orders`. */
  const collectAliases = (scope: Node, inherited = new Map<string, string>()) => {
    const aliases = new Map(inherited);
    for (const declaration of descendantsWhere(scope, isVariableDeclaration)) {
      if (!isIdentifier(declaration.name)) continue;
      const text = declaration.initializer?.getText();
      if (!text?.includes('yield')) continue;
      const serviceName = findServiceName(text);
      if (serviceName) aliases.set(declaration.name.text, serviceName);
    }
    return aliases;
  };

  // 2. Implementations given to `Layer.effect(Service, ...)` for services without `make`.
  for (const sourceFile of sourceFiles) {
    for (const call of descendantsWhere(sourceFile, isCallExpression)) {
      if (call.expression.getText() !== 'Layer.effect') continue;
      const [serviceArgument, implementationArgument] = call.arguments;
      if (!serviceArgument || !implementationArgument) continue;
      const serviceName = findServiceName(serviceArgument.getText());
      if (!serviceName || factories.has(serviceName)) continue;
      const factory = findFactoryFunction(implementationArgument);
      if (factory) factories.set(serviceName, factory);
    }
  }

  // 3. Methods from the returned implementation, which carry the real span names.
  const methodImplementations = new Map<string, { node: Node; serviceName: string }>();
  const helperImplementations = new Map<string, FunctionNode>();
  const serviceAliases = new Map<string, Map<string, string>>();
  for (const [serviceName, factory] of factories) {
    const service = services.get(serviceName);
    if (!service) continue;
    const aliases = collectAliases(factory);
    serviceAliases.set(serviceName, aliases);
    service.dependencies = [...new Set(aliases.values())]
      .filter((dependency) => dependency !== serviceName)
      .toSorted();
    const returned = findReturnedObject(factory);
    if (returned) {
      const methods: Array<ArchitectureMethod> = [];
      for (const property of returned.properties) {
        const methodName = propertyName(property);
        if (!methodName) continue;
        const implementation = methodImplementation(property, factory);
        if (!implementation) continue;
        const method = {
          id: `${serviceName}.${methodName}`,
          name: methodName,
          spanName: findSpanName(implementation) ?? `${serviceName}.${methodName}`,
          ...location(property),
        };
        methods.push(method);
        methodImplementations.set(method.id, {
          node: findEffectFunction(implementation) ?? implementation,
          serviceName,
        });
      }
      if (methods.length > 0) service.methods = methods;
    }
    for (const declaration of descendantsWhere(factory, isVariableDeclaration)) {
      if (!isIdentifier(declaration.name)) continue;
      const implementation = findEffectFunction(declaration.initializer);
      if (implementation) {
        helperImplementations.set(`${serviceName}.${declaration.name.text}`, implementation);
      }
    }
  }

  const knownMethods = new Map(
    [...services.values()].map((service) => [
      service.name,
      new Set(service.methods.map((method) => method.name)),
    ]),
  );
  const isKnownMethod = (service: string, method: string | undefined): method is string =>
    method !== undefined && (knownMethods.get(service)?.has(method) ?? false);

  // 4. Use cases: exported named programs in use-case files.
  const useCases: Array<ArchitectureUseCase> = [];
  for (const sourceFile of sourceFiles) {
    if (groupOf(sourceFile) !== 'usecase') continue;
    const exported = exportedNames(sourceFile);
    for (const declaration of topLevelVariables(sourceFile)) {
      if (!isExported(declaration, exported)) continue;
      const initializer = declaration.initializer;
      const spanName = findSpanName(initializer);
      const implementation = findEffectFunction(initializer);
      if (!spanName || !implementation) continue;
      const aliases = collectAliases(implementation);
      const calls: Array<string> = [];
      for (const access of descendantsWhere(implementation, isPropertyAccessExpression)) {
        const { root, properties } = propertyAccessPath(access);
        const targetService = root ? aliases.get(root) : undefined;
        const targetMethod = properties[0];
        if (!targetService || !isKnownMethod(targetService, targetMethod)) continue;
        calls.push(`${targetService}.${targetMethod}`);
      }
      useCases.push({
        id: `usecase:${spanName}`,
        name: declaration.name.getText(),
        spanName,
        domain: domainOf(sourceFile),
        ...location(declaration),
        dependencies: [...new Set(aliases.values())].toSorted(),
        calls: [...new Set(calls)].toSorted(),
      });
    }
  }

  // 5. Method → method calls across services, following local helpers of the source service.
  const methodEdges: Array<ArchitectureEdge> = [];
  const collectMethodEdges = (
    source: { id: string; serviceName: string },
    node: Node,
    aliases: Map<string, string>,
    visitedHelpers: Set<string>,
    via: string | null,
  ) => {
    const localAliases = collectAliases(node, aliases);
    for (const access of descendantsWhere(node, isPropertyAccessExpression)) {
      const { root, properties } = propertyAccessPath(access);
      const targetService = root ? localAliases.get(root) : undefined;
      if (!targetService || targetService === source.serviceName) continue;
      const targetMethod = properties[0];
      if (!isKnownMethod(targetService, targetMethod)) continue;
      methodEdges.push({
        kind: 'calls',
        from: source.id,
        to: `${targetService}.${targetMethod}`,
        sourceService: source.serviceName,
        targetService,
        ...(via ? { via } : {}),
      });
    }
    for (const call of descendantsWhere(node, isCallExpression)) {
      if (!isIdentifier(call.expression)) continue;
      const helperName = call.expression.text;
      const helperId = `${source.serviceName}.${helperName}`;
      const helper = helperImplementations.get(helperId);
      if (!helper || visitedHelpers.has(helperId)) continue;
      visitedHelpers.add(helperId);
      collectMethodEdges(source, helper, localAliases, visitedHelpers, helperName);
    }
  };
  for (const [id, { node, serviceName }] of methodImplementations) {
    collectMethodEdges(
      { id, serviceName },
      node,
      serviceAliases.get(serviceName) ?? new Map(),
      new Set(),
      null,
    );
  }

  const dependencyEdges: Array<ArchitectureEdge> = [...services.values()].flatMap((service) =>
    service.dependencies.map((dependency) => ({
      kind: 'requires' as const,
      from: service.name,
      to: dependency,
      sourceService: service.name,
      targetService: dependency,
    })),
  );
  const edges = [...dependencyEdges, ...methodEdges]
    .filter(
      (edge, index, all) =>
        all.findIndex(
          (candidate) =>
            candidate.kind === edge.kind &&
            candidate.from === edge.from &&
            candidate.to === edge.to &&
            candidate.via === edge.via,
        ) === index,
    )
    .toSorted((left, right) =>
      `${left.from}:${left.to}`.localeCompare(`${right.from}:${right.to}`),
    );

  // 6. Layer roots: variables merging service layers.
  const layerRoots: Array<ArchitectureLayerRoot> = [];
  for (const sourceFile of sourceFiles) {
    for (const declaration of topLevelVariables(sourceFile)) {
      const text = declaration.initializer?.getText();
      if (!text?.includes('Layer.mergeAll')) continue;
      const provided = serviceNames.filter((name) => text.includes(`${name}.`)).toSorted();
      if (provided.length === 0) continue;
      const name = declaration.name.getText();
      layerRoots.push({ id: name, name, services: provided, ...location(declaration) });
    }
  }

  // 7. Programs: every span name, owned by a use case, a method, or the file it lives in.
  for (const service of services.values()) service.methods = service.methods.toSorted(byName);
  const sortedServices: Array<ArchitectureService> = [...services.values()].toSorted(byName);
  const programs = new Map<string, ArchitectureProgram>();
  for (const useCase of useCases) {
    programs.set(useCase.spanName, { ...useCase, group: 'usecase', owner: null });
  }
  for (const service of sortedServices) {
    for (const method of service.methods) {
      programs.set(method.spanName, {
        ...method,
        domain: service.domain,
        group: service.kind,
        owner: service.name,
      });
    }
  }
  for (const sourceFile of sourceFiles) {
    for (const declaration of descendantsWhere(sourceFile, isVariableDeclaration)) {
      const spanName = findSpanName(declaration.initializer);
      if (!spanName || programs.has(spanName)) continue;
      programs.set(spanName, {
        id: `program:${spanName}`,
        name: declaration.name.getText(),
        spanName,
        domain: domainOf(sourceFile),
        group: groupOf(sourceFile),
        owner: null,
        ...location(declaration),
      });
    }
  }
  const sortedPrograms = [...programs.values()].toSorted(bySpanName);

  return {
    generatedAt: new Date().toISOString(),
    services: sortedServices,
    useCases: useCases.toSorted(bySpanName),
    programs: sortedPrograms,
    edges,
    layerRoots: layerRoots.toSorted(byName),
    stats: {
      services: sortedServices.length,
      methods: sortedServices.reduce((count, service) => count + service.methods.length, 0),
      programs: sortedPrograms.length,
      useCases: useCases.length,
      useCaseCalls: useCases.reduce((count, useCase) => count + useCase.calls.length, 0),
      serviceDependencies: dependencyEdges.length,
      methodCalls: methodEdges.length,
    },
  };
};
