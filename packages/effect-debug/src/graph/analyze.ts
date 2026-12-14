/**
 * The architecture graph, read from the TypeScript checker rather than from source text: a layer
 * is whatever is typed `Layer<ROut, E, RIn>`, a service whatever class carries a literal `key` and
 * a `Service` shape, and a call whatever reference resolves to a method or a program. No naming
 * convention is assumed. Only the span names come from syntax: the literal given to `Effect.fn` or
 * `Effect.withSpan`, when the checker resolves the call to effect's own function.
 */
import path from 'node:path';
import {
  isCallExpression,
  isClassDeclaration,
  isExportDeclaration,
  isIdentifier,
  isMethodDeclaration,
  isNamedExports,
  isNoSubstitutionTemplateLiteral,
  isObjectLiteralExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertyDeclaration,
  isShorthandPropertyAssignment,
  isStringLiteral,
  isVariableDeclaration,
  isVariableStatement,
  SyntaxKind,
  type Node,
  type SourceFile,
} from 'typescript/unstable/ast';
import {
  type Checker,
  type NodeHandle,
  type Symbol as TsSymbol,
  type Type,
  isTypeReference,
  SymbolFlags,
  TypeFlags,
} from 'typescript/unstable/sync';
import type {
  ArchitectureGraph,
  ArchitectureLayer,
  ArchitectureMethod,
  ArchitectureProgram,
  ArchitectureService,
  SourceLocation,
} from './ArchitectureGraph.ts';

export interface AnalyzeInput {
  readonly checker: Checker;
  readonly sourceFiles: ReadonlyArray<SourceFile>;
  /** Directory `file` paths are relative to. */
  readonly projectRoot: string;
}

/** Types computed from a generic (`R`, `Exclude<R, …>`) name no service. */
const genericFlags =
  TypeFlags.TypeParameter |
  TypeFlags.Conditional |
  TypeFlags.Substitution |
  TypeFlags.Index |
  TypeFlags.IndexedAccess;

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

/** Names a file exports with `export { name }`. */
const exportListOf = (sourceFile: SourceFile) =>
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

const handleKey = (handle: NodeHandle) => `${handle.path}#${handle.index}`;

const isFromEffect = (symbol: TsSymbol | undefined) =>
  symbol?.declarations.some((declaration) =>
    declaration.path.replaceAll('\\', '/').includes('/node_modules/effect/'),
  ) ?? false;

const literalText = (node: Node | undefined): string | null =>
  node && (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) ? node.text : null;

const unique = <A>(values: Iterable<A>) => [...new Set(values)];

const membersOf = (type: Type) =>
  (type.isUnionType() ? type.getTypes() : [type]).filter(
    (member) => !(member.flags & TypeFlags.Never),
  );

/** A function, method or arrow under analysis: a method, a program or a local helper. */
interface Unit {
  readonly id: string;
  readonly kind: 'method' | 'program' | 'helper';
  readonly name: string;
  readonly location: SourceLocation;
  readonly exported: boolean;
  spanName: string | null;
  requires: ReadonlyArray<string>;
  body: Node;
  readonly calls: Set<string>;
}

export const analyze = ({ checker, sourceFiles, projectRoot }: AnalyzeInput): ArchitectureGraph => {
  const nodesByFile = new Map(sourceFiles.map((file) => [file, descendants(file)]));
  const allNodes = [...nodesByFile.values()].flat();
  const location = (node: Node): SourceLocation => {
    const sourceFile = node.getSourceFile();
    return {
      file: path.relative(projectRoot, sourceFile.fileName).split(path.sep).join('/'),
      line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
    };
  };
  const resolve = (symbol: TsSymbol | undefined) =>
    symbol && symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  /** `Effect<A, E, R>`, directly or as what a function returns. */
  const effectOf = (type: Type | undefined): Type | undefined => {
    if (!type) return undefined;
    if (type.getSymbol()?.name === 'Effect' && isFromEffect(type.getSymbol())) return type;
    const [signature] = checker.getSignaturesOfType(type, 0);
    const result = signature && checker.getReturnTypeOfSignature(signature);
    return result?.getSymbol()?.name === 'Effect' && isFromEffect(result.getSymbol())
      ? result
      : undefined;
  };

  // 1. Services: classes whose instance has a literal `key` and a `Service` shape.
  const services = new Map<
    string,
    {
      readonly service: Omit<ArchitectureService, 'methods' | 'requires' | 'layers'>;
      readonly shape: Type;
      readonly methods: Map<string, ReadonlyArray<string>>;
      requires: ReadonlyArray<string>;
      readonly layers: Array<string>;
    }
  >();
  const keyByTypeId = new Map<number, string>();
  /** A shape property's declaration → `<key>#<method>`. */
  const methodByDeclaration = new Map<string, string>();
  for (const node of allNodes) {
    if (!isClassDeclaration(node) || !node.name) continue;
    const symbol = checker.getSymbolAtLocation(node.name);
    if (!symbol) continue;
    const instance = checker.getDeclaredTypeOfSymbol(symbol);
    const keyProperty = checker.getPropertyOfType(instance, 'key');
    const shapeProperty = checker.getPropertyOfType(instance, 'Service');
    if (!keyProperty || !shapeProperty) continue;
    if (!checker.getPropertyOfType(instance, '~effect/Context/Service')) continue;
    const keyType = checker.getTypeOfSymbol(keyProperty);
    const key = keyType?.isStringLiteralType() ? keyType.value : node.name.text;
    const shape = checker.getTypeOfSymbol(shapeProperty);
    if (!shape) continue;
    const methods = new Map<string, ReadonlyArray<string>>();
    for (const property of checker.getPropertiesOfType(shape)) {
      if (!effectOf(checker.getTypeOfSymbol(property))) continue;
      const declarations = property.declarations.map(handleKey);
      methods.set(property.name, declarations);
      for (const declaration of declarations) {
        methodByDeclaration.set(declaration, `${key}#${property.name}`);
      }
    }
    services.set(key, {
      service: { key, name: node.name.text, ...location(node) },
      shape,
      methods,
      requires: [],
      layers: [],
    });
    keyByTypeId.set(instance.id, key);
  }

  /** A requirement by its service key: ours, or a library's; else its printed type. */
  const keyOf = (type: Type): string | null => {
    const known = keyByTypeId.get(type.id);
    if (known) return known;
    const keyProperty = type.isObjectType() ? checker.getPropertyOfType(type, 'key') : undefined;
    const keyType = keyProperty && checker.getTypeOfSymbol(keyProperty);
    if (keyType?.isStringLiteralType()) return keyType.value;
    if (type.flags & genericFlags) return null;
    return checker.typeToString(type);
  };
  const keysOf = (type: Type | undefined) =>
    type ? unique(membersOf(type).flatMap((member) => keyOf(member) ?? [])).toSorted() : [];

  // 2. Layers: every variable or property typed `Layer<ROut, E, RIn>`.
  const layers: Array<ArchitectureLayer & { readonly body: Node | undefined }> = [];
  const layerByDeclaration = new Map<string, string>();
  for (const node of allNodes) {
    if (!(isVariableDeclaration(node) || isPropertyDeclaration(node))) continue;
    if (!isIdentifier(node.name)) continue;
    const type = checker.getTypeAtLocation(node.name);
    if (type?.getSymbol()?.name !== 'Layer' || !isFromEffect(type.getSymbol())) continue;
    if (!isTypeReference(type)) continue;
    const [provides, error, requires] = checker.getTypeArguments(type);
    const owner =
      isPropertyDeclaration(node) && node.parent && isClassDeclaration(node.parent)
        ? node.parent.name?.text
        : undefined;
    const id = owner ? `${owner}.${node.name.text}` : node.name.text;
    const layer = {
      id,
      ...location(node),
      provides: keysOf(provides),
      requires: keysOf(requires),
      errors: error ? membersOf(error).map((member) => checker.typeToString(member)) : [],
      uses: [],
      body: node.initializer,
    };
    layers.push(layer);
    for (const declaration of checker.getSymbolAtLocation(node.name)?.declarations ?? []) {
      layerByDeclaration.set(handleKey(declaration), id);
    }
    for (const key of layer.provides) {
      const entry = services.get(key);
      if (!entry) continue;
      entry.layers.push(id);
      entry.requires = unique([...entry.requires, ...layer.requires]).toSorted();
    }
  }

  /** What each identifier or property name in `node` refers to, imports followed. */
  const referencesIn = (node: Node) => {
    const names = descendants(node).flatMap((child) => {
      if (isPropertyAccessExpression(child)) return [child.name];
      if (isIdentifier(child) && !(child.parent && isPropertyAccessExpression(child.parent))) {
        return [child];
      }
      return [];
    });
    return names.length === 0
      ? []
      : checker.getSymbolAtLocation(names).flatMap((symbol) => resolve(symbol)?.declarations ?? []);
  };

  const finishedLayers: Array<ArchitectureLayer> = layers.map(({ body, ...layer }) => ({
    id: layer.id,
    file: layer.file,
    line: layer.line,
    provides: layer.provides,
    requires: layer.requires,
    errors: layer.errors,
    uses: body
      ? unique(
          referencesIn(body).flatMap((declaration) => {
            const used = layerByDeclaration.get(handleKey(declaration));
            return used && used !== layer.id ? [used] : [];
          }),
        )
      : [],
  }));

  // 3. Units: every declaration typed `Effect` or `(…) => Effect`.
  const spanNameOf = (node: Node | undefined): string | null => {
    if (!node) return null;
    for (const call of [node, ...descendants(node)]) {
      if (!isCallExpression(call) || !isPropertyAccessExpression(call.expression)) continue;
      const name = call.expression.name.text;
      if (name !== 'fn' && name !== 'withSpan') continue;
      const spanName = literalText(call.arguments[0]);
      if (spanName && isFromEffect(resolve(checker.getSymbolAtLocation(call.expression)))) {
        return spanName;
      }
    }
    return null;
  };
  /** The service whose shape an object literal implements: `Layer.effect(Service, { … })`. */
  const implementedService = (object: Node) => {
    const contextual = isObjectLiteralExpression(object)
      ? checker.getContextualType(object)
      : undefined;
    if (!contextual) return undefined;
    return [...services.values()].find(
      ({ shape }) =>
        shape.id === contextual.id ||
        (checker.isTypeAssignableTo(contextual, shape) &&
          checker.isTypeAssignableTo(shape, contextual)),
    );
  };

  const units = new Map<string, Unit>();
  /** A declaration → the unit it is, for methods declared in a shape and implemented elsewhere. */
  const unitByDeclaration = new Map<string, string>();
  const shorthands: Array<{ readonly unit: Unit; readonly node: Node }> = [];
  for (const [sourceFile, nodes] of nodesByFile) {
    const exportList = exportListOf(sourceFile);
    for (const node of nodes) {
      const isVariable = isVariableDeclaration(node) && isIdentifier(node.name);
      const isProperty =
        isPropertyAssignment(node) ||
        isShorthandPropertyAssignment(node) ||
        isMethodDeclaration(node);
      if (!isVariable && !isProperty) continue;
      const symbol = checker.getSymbolAtLocation(node.name);
      const declaration =
        symbol?.declarations.find((candidate) => candidate.path === sourceFile.fileName) ??
        symbol?.declarations[0];
      if (!symbol || !declaration) continue;
      const effect = effectOf(checker.getTypeOfSymbol(symbol));
      if (!effect) continue;
      const name = node.name.getText();
      const declarationKey = handleKey(declaration);
      let method = methodByDeclaration.get(declarationKey);
      if (!method && isProperty && node.parent) {
        const implemented = implementedService(node.parent);
        if (implemented?.methods.has(name)) method = `${implemented.service.key}#${name}`;
      }
      const statement = node.parent?.parent;
      const topLevel =
        isVariable && statement !== undefined && isVariableStatement(statement)
          ? statement.parent === sourceFile
          : false;
      const exported =
        topLevel &&
        statement !== undefined &&
        isVariableStatement(statement) &&
        ((statement.modifiers?.some((modifier) => modifier.kind === SyntaxKind.ExportKeyword) ??
          false) ||
          exportList.has(name));
      const body =
        isPropertyAssignment(node) || isVariableDeclaration(node)
          ? (node.initializer ?? node)
          : node;
      const id = method ?? (topLevel ? `${location(node).file}#${name}` : declarationKey);
      const unit: Unit = {
        id,
        kind: method ? 'method' : topLevel ? 'program' : 'helper',
        name: method ? method.slice(method.lastIndexOf('#') + 1) : name,
        location: location(node),
        exported,
        spanName: spanNameOf(body),
        requires: isTypeReference(effect) ? keysOf(checker.getTypeArguments(effect)[2]) : [],
        body,
        calls: new Set(),
      };
      units.set(id, unit);
      unitByDeclaration.set(declarationKey, id);
      if (isShorthandPropertyAssignment(node)) shorthands.push({ unit, node });
    }
  }
  for (const [declaration, method] of methodByDeclaration) {
    if (units.has(method)) unitByDeclaration.set(declaration, method);
  }
  // `return { refund }`: the method is the local `refund`, which then is no helper of its own.
  for (const { unit, node } of shorthands) {
    if (!isShorthandPropertyAssignment(node)) continue;
    const local = checker.getShorthandAssignmentValueSymbol(node)?.declarations[0];
    const helper = local && units.get(unitByDeclaration.get(handleKey(local)) ?? '');
    if (!local || !helper || helper === unit) continue;
    unit.spanName ??= helper.spanName;
    unit.body = helper.body;
    units.delete(helper.id);
    unitByDeclaration.set(handleKey(local), unit.id);
  }

  // 4. Calls: the references in each unit that resolve to another unit.
  for (const unit of units.values()) {
    for (const declaration of referencesIn(unit.body)) {
      const target = unitByDeclaration.get(handleKey(declaration));
      if (target && target !== unit.id && units.has(target)) unit.calls.add(target);
    }
  }
  /** A call through a local helper is a call of its caller. */
  const callsOf = (unit: Unit) => {
    const result = new Set<string>();
    const seen = new Set<string>([unit.id]);
    const visit = (calls: Iterable<string>) => {
      for (const id of calls) {
        if (seen.has(id)) continue;
        seen.add(id);
        const target = units.get(id);
        if (target?.kind === 'helper') visit(target.calls);
        else if (target) result.add(id);
      }
    };
    visit(unit.calls);
    return [...result].toSorted();
  };

  const finishedServices: Array<ArchitectureService> = [...services.values()]
    .map(({ service, methods, requires, layers: provided }) => ({
      key: service.key,
      name: service.name,
      file: service.file,
      line: service.line,
      methods: [...methods.keys()]
        .map((name): ArchitectureMethod => {
          const id = `${service.key}#${name}`;
          const unit = units.get(id);
          // Without an implementation in the project, the method is located at its service.
          return {
            id,
            name,
            spanName: unit?.spanName ?? null,
            calls: unit ? callsOf(unit) : [],
            file: unit?.location.file ?? service.file,
            line: unit?.location.line ?? service.line,
          };
        })
        .toSorted((left, right) => left.name.localeCompare(right.name)),
      requires,
      layers: provided.toSorted(),
    }))
    .toSorted((left, right) => left.key.localeCompare(right.key));
  const programs: Array<ArchitectureProgram> = [...units.values()]
    .filter((unit) => unit.kind === 'program')
    .map((unit) => ({
      id: unit.id,
      name: unit.name,
      spanName: unit.spanName,
      exported: unit.exported,
      requires: unit.requires,
      calls: callsOf(unit),
      file: unit.location.file,
      line: unit.location.line,
    }))
    .toSorted((left, right) => left.id.localeCompare(right.id));
  const sortedLayers = finishedLayers.toSorted((left, right) => left.id.localeCompare(right.id));
  const methodCount = finishedServices.reduce(
    (count, service) => count + service.methods.length,
    0,
  );
  return {
    version: 2,
    generatedAt: new Date().toISOString(),
    services: finishedServices,
    programs,
    layers: sortedLayers,
    stats: {
      services: finishedServices.length,
      methods: methodCount,
      programs: programs.length,
      layers: sortedLayers.length,
      calls:
        finishedServices.reduce(
          (count, service) =>
            count + service.methods.reduce((sum, method) => sum + method.calls.length, 0),
          0,
        ) + programs.reduce((count, program) => count + program.calls.length, 0),
    },
  };
};
