/**
 * The outline itself: a parse tree in, declarations with line ranges out (#28).
 *
 * **What a declaration is, and why the table is per grammar.** A skeleton is for navigation, so it
 * lists what a reader would jump to: functions, types, members, and the containers they live in — not
 * every assignment. That question is grammatical, and the 15 grammars this build has rules for disagree
 * about node names, fields and which nodes hold members. So each grammar gets a table:
 *
 * - `kinds` — node type to the word shown in the outline;
 * - `members` — for a declaration, the **field** holding its members. This is what keeps locals out: a
 *   TypeScript `class_body` holds declarations and a `statement_block` almost never does, and both are
 *   just children of something. A field name plus a type list cannot confuse them, which a type list
 *   alone would (`statement_block` is both a namespace body and a function body);
 * - `wrappers` — nodes that hold declarations at the same depth, e.g. `export_statement` or `@media`;
 * - `containers` — nodes that hold declarations without being either, e.g. Go's `struct_type`;
 * - `names`, `refine` — the two places a `name` field is not enough, e.g. a C declarator chain, and a
 *   `declaration` that is a function prototype rather than a variable.
 *
 * Adding a grammar means adding a table, and the test that parses a snippet in every language is what
 * says the table is right. There is no generic fallback on purpose: a heuristic that guesses
 * declaration-ness from node names produces plausible, wrong outlines, which is the failure mode §4
 * calls the most expensive kind.
 *
 * **No bodies.** Nothing here reads a body's text; an entry carries the name's own line range, so a
 * 2,000-line function is one line of outline.
 */
import type { Node } from "web-tree-sitter";

/** One declaration, with the 1-based inclusive lines a reader would open. */
export interface Declaration {
  readonly name: string;
  /** The word shown before the name: `function`, `class`, `method`, `field`, … */
  readonly kind: string;
  readonly startLine: number;
  readonly endLine: number;
  /** 0 for a top-level declaration, 1 for a member of one, and so on. */
  readonly depth: number;
}

/** How one grammar's tree becomes an outline. */
export interface OutlineRules {
  readonly kinds: Readonly<Record<string, string>>;
  readonly wrappers: ReadonlySet<string>;
  readonly containers: ReadonlySet<string>;
  /** Declaration node type to the field holding its members; absent means it has none. */
  readonly members: Readonly<Record<string, string>>;
  /** Declaration node type to child types holding its members, when the grammar has no such field. */
  readonly memberTypes?: Readonly<Record<string, ReadonlySet<string>>>;
  /** Node type to a name reader, when the node has no `name` field that says what it is. */
  readonly names?: Readonly<Record<string, (node: Node) => string | undefined>>;
  /** Node type to a kind decided by the node, when one type covers two things. */
  readonly refine?: Readonly<
    Record<string, (node: Node) => string | undefined>
  >;
}

/** A name is shown on one line, so it is cut at 100 characters and its whitespace collapsed. */
const MAX_NAME = 100;

function clean(text: string): string | undefined {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed === "") return undefined;
  return collapsed.length > MAX_NAME
    ? `${collapsed.slice(0, MAX_NAME - 1)}…`
    : collapsed;
}

/** The node's own first line, without the brace or colon that opens its body. */
function firstLine(node: Node): string | undefined {
  const line = node.text.split("\n")[0];
  if (line === undefined) return undefined;
  return clean(line.replace(/[{:]\s*$/u, ""));
}

/** The text of a named field, cleaned, or `undefined` when the field is absent. */
function field(node: Node, name: string): string | undefined {
  const child = node.childForFieldName(name);
  if (child === null || child.isMissing) return undefined;
  return clean(child.text);
}

/** The first descendant of one of `types`, breadth-first and bounded, for grammars with no field. */
function descendantOf(
  node: Node,
  types: ReadonlySet<string>,
  depth = 3,
): Node | undefined {
  if (depth === 0) return undefined;
  for (const child of node.namedChildren) {
    if (types.has(child.type)) return child;
    const found = descendantOf(child, types, depth - 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Node types that name something, for the end of a declarator chain. */
const NAME_LIKE = new Set([
  "identifier",
  "type_identifier",
  "field_identifier",
  "property_identifier",
  "variable_name",
  "namespace_identifier",
  "package_identifier",
  "destructor_name",
  "operator_name",
  "constant",
  "name",
  "word",
]);

/**
 * The name at the end of a C-family declarator chain.
 *
 * `int free_function(int a, char *b)` puts the name behind `declarator: (function_declarator
 * declarator: (identifier))`, and a return type that is itself a pointer adds another layer, so the
 * chain is followed rather than a fixed path assumed.
 */
function declaratorName(node: Node): string | undefined {
  let current = node;
  for (let hops = 0; hops < 12; hops += 1) {
    const next = current.childForFieldName("declarator");
    if (next === null) break;
    current = next;
    const named = field(current, "name");
    if (named !== undefined) return named;
  }
  if (NAME_LIKE.has(current.type)) return clean(current.text);
  const qualified = field(current, "name");
  if (qualified !== undefined) return qualified;
  return firstLine(node);
}

/** True when the declarator chain ends in a function declarator: a prototype, not a variable. */
function callsLikeFunction(node: Node): boolean {
  let current = node;
  for (let hops = 0; hops < 12; hops += 1) {
    if (current.type === "function_declarator") return true;
    const next = current.childForFieldName("declarator");
    if (next === null) return false;
    current = next;
  }
  return false;
}

/**
 * The first descendant of one of `types`, as a name: several grammars put a name in a *node type*
 * (`(name)`, `(variable_name)`) rather than in a field, and PHP's `const` and `property` both do.
 */
function namedChildText(
  node: Node,
  types: ReadonlySet<string>,
): string | undefined {
  const found = descendantOf(node, types);
  return found === undefined ? undefined : clean(found.text);
}

/** A variable declaration names its first declarator, which is where `const x = …` keeps `x`. */
function firstDeclaratorName(node: Node): string | undefined {
  const declarator = descendantOf(
    node,
    new Set(["variable_declarator", "init_declarator", "assignable"]),
  );
  if (declarator === undefined) return firstLine(node);
  return field(declarator, "name") ?? declaratorName(declarator);
}

/** Rust's `impl` names its target, and its trait when there is one. */
function implName(node: Node): string | undefined {
  const target = field(node, "type");
  const trait = field(node, "trait");
  if (target === undefined) return firstLine(node);
  return trait === undefined ? target : `${trait} for ${target}`;
}

const NONE: ReadonlySet<string> = new Set<string>();

/** TypeScript and TSX: the same shapes, and TSX adds JSX nodes rather than replacing any. */
const TYPESCRIPT: OutlineRules = {
  kinds: {
    function_declaration: "function",
    function_signature: "function",
    generator_function_declaration: "function",
    class_declaration: "class",
    abstract_class_declaration: "class",
    interface_declaration: "interface",
    type_alias_declaration: "type",
    enum_declaration: "enum",
    internal_module: "namespace",
    lexical_declaration: "variable",
    variable_declaration: "variable",
    method_definition: "method",
    method_signature: "method",
    abstract_method_signature: "method",
    public_field_definition: "field",
    property_signature: "property",
    enum_assignment: "variant",
  },
  wrappers: new Set(["export_statement"]),
  containers: NONE,
  members: {
    class_declaration: "body",
    abstract_class_declaration: "body",
    interface_declaration: "body",
    enum_declaration: "body",
    internal_module: "body",
  },
  names: {
    lexical_declaration: firstDeclaratorName,
    variable_declaration: firstDeclaratorName,
  },
};

const JAVASCRIPT: OutlineRules = {
  kinds: {
    function_declaration: "function",
    generator_function_declaration: "function",
    class_declaration: "class",
    lexical_declaration: "variable",
    variable_declaration: "variable",
    method_definition: "method",
    field_definition: "field",
  },
  wrappers: new Set(["export_statement"]),
  containers: NONE,
  members: { class_declaration: "body" },
  names: {
    lexical_declaration: firstDeclaratorName,
    variable_declaration: firstDeclaratorName,
  },
};

const RUST: OutlineRules = {
  kinds: {
    function_item: "function",
    function_signature_item: "function",
    struct_item: "struct",
    union_item: "union",
    enum_item: "enum",
    trait_item: "trait",
    impl_item: "impl",
    type_item: "type",
    const_item: "constant",
    static_item: "static",
    mod_item: "module",
    macro_definition: "macro",
    field_declaration: "field",
    enum_variant: "variant",
  },
  wrappers: NONE,
  containers: NONE,
  members: {
    struct_item: "body",
    union_item: "body",
    enum_item: "body",
    trait_item: "body",
    impl_item: "body",
    mod_item: "body",
  },
  names: { impl_item: implName },
};

const PYTHON: OutlineRules = {
  kinds: {
    function_definition: "function",
    class_definition: "class",
  },
  wrappers: new Set(["decorated_definition"]),
  containers: NONE,
  members: { class_definition: "body" },
};

const CPP: OutlineRules = {
  kinds: {
    function_definition: "function",
    declaration: "declaration",
    field_declaration: "field",
    class_specifier: "class",
    struct_specifier: "struct",
    union_specifier: "union",
    enum_specifier: "enum",
    namespace_definition: "namespace",
    type_definition: "typedef",
    preproc_def: "define",
    preproc_function_def: "define",
    enumerator: "variant",
  },
  wrappers: new Set(["template_declaration", "linkage_specification"]),
  containers: NONE,
  members: {
    class_specifier: "body",
    struct_specifier: "body",
    union_specifier: "body",
    enum_specifier: "body",
    namespace_definition: "body",
  },
  names: {
    function_definition: declaratorName,
    declaration: declaratorName,
    field_declaration: declaratorName,
    type_definition: declaratorName,
  },
  // `declaration` covers `int x;` and `int f(void);` in one node type, and `field_declaration` covers a
  // class's data members and its method prototypes. The kind is what tells a reader which one they are
  // looking at, so it is decided from the declarator rather than guessed from the type.
  refine: {
    declaration: (node) => (callsLikeFunction(node) ? "function" : "variable"),
    field_declaration: (node) => (callsLikeFunction(node) ? "method" : "field"),
  },
};

const SHELL: OutlineRules = {
  kinds: {
    function_definition: "function",
    variable_assignment: "variable",
  },
  wrappers: NONE,
  containers: NONE,
  members: {},
};

const GO: OutlineRules = {
  kinds: {
    function_declaration: "function",
    method_declaration: "method",
    type_spec: "type",
    const_spec: "constant",
    var_spec: "variable",
    field_declaration: "field",
    method_elem: "method",
  },
  wrappers: new Set([
    "type_declaration",
    "const_declaration",
    "var_declaration",
  ]),
  containers: new Set([
    "struct_type",
    "interface_type",
    "field_declaration_list",
  ]),
  // `type_spec` has no `body`: its members hang off `type` (`struct_type` or `interface_type`), which
  // is a container rather than a wrapper because the spec is a declaration and its fields are members.
  members: { type_spec: "type" },
};

const JAVA: OutlineRules = {
  kinds: {
    class_declaration: "class",
    interface_declaration: "interface",
    enum_declaration: "enum",
    record_declaration: "record",
    annotation_type_declaration: "annotation",
    method_declaration: "method",
    constructor_declaration: "constructor",
    field_declaration: "field",
    enum_constant: "variant",
  },
  wrappers: NONE,
  containers: NONE,
  members: {
    class_declaration: "body",
    interface_declaration: "body",
    enum_declaration: "body",
    record_declaration: "body",
    annotation_type_declaration: "body",
  },
  names: { field_declaration: firstDeclaratorName },
};

const RUBY: OutlineRules = {
  kinds: {
    class: "class",
    module: "module",
    method: "method",
    singleton_method: "method",
  },
  wrappers: NONE,
  containers: NONE,
  members: { class: "body", module: "body" },
};

const PHP: OutlineRules = {
  kinds: {
    function_definition: "function",
    class_declaration: "class",
    interface_declaration: "interface",
    trait_declaration: "trait",
    enum_declaration: "enum",
    method_declaration: "method",
    property_declaration: "property",
    const_declaration: "constant",
    namespace_definition: "namespace",
  },
  wrappers: NONE,
  containers: NONE,
  members: {
    class_declaration: "body",
    interface_declaration: "body",
    trait_declaration: "body",
    enum_declaration: "body",
  },
  names: {
    // `private int $count = 0;` keeps its name in a `variable_name` node and `const MAX = 10;` in a
    // `name` node, neither of them a field.
    property_declaration: (node) =>
      namedChildText(node, new Set(["variable_name"])) ?? firstLine(node),
    const_declaration: (node) =>
      namedChildText(node, new Set(["name"])) ?? firstLine(node),
  },
};

const CSHARP: OutlineRules = {
  kinds: {
    class_declaration: "class",
    interface_declaration: "interface",
    struct_declaration: "struct",
    enum_declaration: "enum",
    record_declaration: "record",
    delegate_declaration: "delegate",
    method_declaration: "method",
    constructor_declaration: "constructor",
    property_declaration: "property",
    field_declaration: "field",
    event_declaration: "event",
    enum_member_declaration: "variant",
    namespace_declaration: "namespace",
    file_scoped_namespace_declaration: "namespace",
  },
  wrappers: NONE,
  containers: NONE,
  members: {
    class_declaration: "body",
    interface_declaration: "body",
    struct_declaration: "body",
    enum_declaration: "body",
    record_declaration: "body",
    namespace_declaration: "body",
  },
  names: { field_declaration: firstDeclaratorName },
};

const CSS: OutlineRules = {
  kinds: { rule_set: "rule" },
  // A media query or a keyframes block is a container, not a declaration a reader jumps to, so the
  // rules inside it are listed at the same depth as the ones outside it.
  wrappers: new Set([
    "media_statement",
    "supports_statement",
    "keyframes_statement",
    "layer_statement",
  ]),
  containers: new Set(["block"]),
  members: {},
  names: { rule_set: trimSelector },
};

function trimSelector(node: Node): string | undefined {
  const selectors = node.children.find((child) => child.type === "selectors");
  if (selectors === undefined) return firstLine(node);
  return clean(selectors.text.replace(/\s+/gu, " "));
}

const INI: OutlineRules = {
  kinds: { section: "section", setting: "setting" },
  wrappers: NONE,
  containers: NONE,
  members: {},
  // `[section]` keeps its settings as unnamed children, so the member rule is by type.
  memberTypes: { section: new Set(["setting"]) },
  names: {
    section: (node) => textOf(node, "section_name") ?? firstLine(node),
    setting: (node) => textOf(node, "setting_name") ?? firstLine(node),
  },
};

/** The text of the first child of a type, for grammars whose names are anonymous nodes. */
function textOf(node: Node, type: string): string | undefined {
  const child = node.children.find((candidate) => candidate.type === type);
  return child === undefined ? undefined : clean(child.text);
}

const POWERSHELL: OutlineRules = {
  kinds: { function_statement: "function" },
  // A PowerShell file is a `program` of `statement_list`s, and a function is a statement inside one.
  wrappers: new Set(["statement_list"]),
  containers: NONE,
  members: {},
  names: {
    function_statement: (node) =>
      textOf(node, "function_name") ?? firstLine(node),
  },
};

/** The table, by grammar name. A grammar absent here has no rules, which is a build error, not a file. */
const RULES: Readonly<Record<string, OutlineRules>> = {
  typescript: TYPESCRIPT,
  tsx: TYPESCRIPT,
  javascript: JAVASCRIPT,
  rust: RUST,
  python: PYTHON,
  cpp: CPP,
  bash: SHELL,
  go: GO,
  java: JAVA,
  ruby: RUBY,
  php: PHP,
  "c-sharp": CSHARP,
  css: CSS,
  ini: INI,
  powershell: POWERSHELL,
};

/** The rules for a grammar, or `undefined` when this build has none — a bug, asserted by a test. */
export function rulesFor(grammar: string): OutlineRules | undefined {
  return RULES[grammar];
}

/** Every grammar this build has rules for, so a test can require one rule set per shipped grammar. */
export const RULE_GRAMMARS: readonly string[] = Object.keys(RULES).toSorted();

/** The name and kind of a declaration node, or `undefined` when the node names nothing. */
function declarationOf(
  node: Node,
  rules: OutlineRules,
  kind: string,
): { name: string; kind: string } | undefined {
  const reader = rules.names?.[node.type];
  const name =
    (reader === undefined ? field(node, "name") : reader(node)) ??
    firstLine(node);
  if (name === undefined) return undefined;
  const refined = rules.refine?.[node.type]?.(node);
  return { name, kind: refined ?? kind };
}

/** The node holding this declaration's members, when the grammar names a field for it. */
function memberBody(node: Node, rules: OutlineRules): Node | undefined {
  const fieldName = rules.members[node.type];
  if (fieldName === undefined) return undefined;
  const body = node.childForFieldName(fieldName);
  return body === null ? undefined : body;
}

/**
 * Walk a tree and list its declarations.
 *
 * Depth is the nesting of declarations, not of nodes: an `export` wrapper or a Go `type_declaration`
 * adds no level, because a reader does not think of `export` as a container. A declaration's children
 * are only entered through its `members` field, which is what stops a function body from being read as
 * a list of declarations.
 */
export function declarationsIn(
  root: Node,
  rules: OutlineRules,
  limit: number,
): Declaration[] {
  const found: Declaration[] = [];
  collect(root, 0, rules, found, limit);
  return found;
}

function collect(
  node: Node,
  depth: number,
  rules: OutlineRules,
  out: Declaration[],
  limit: number,
): void {
  for (const child of node.namedChildren) {
    if (out.length >= limit) return;
    visit(child, depth, rules, out, limit);
  }
}

function visit(
  node: Node,
  depth: number,
  rules: OutlineRules,
  out: Declaration[],
  limit: number,
): void {
  if (out.length >= limit) return;
  const kind = rules.kinds[node.type];
  if (kind === undefined) {
    // A wrapper (an `export`, a `@media`) or a container (Go's `struct_type`) holds declarations at
    // this depth; nothing else is entered, which is what keeps a body from becoming an outline.
    if (rules.wrappers.has(node.type) || rules.containers.has(node.type))
      collect(node, depth, rules, out, limit);
    return;
  }
  if (!node.isMissing) {
    const declaration = declarationOf(node, rules, kind);
    if (declaration !== undefined) {
      out.push({
        name: declaration.name,
        kind: declaration.kind,
        startLine: node.startPosition.row + 1,
        endLine: node.endPosition.row + 1,
        depth,
      });
    }
  }
  const body = memberBody(node, rules);
  if (body !== undefined) collect(body, depth + 1, rules, out, limit);
  const types = rules.memberTypes?.[node.type];
  if (types !== undefined) {
    for (const child of node.namedChildren) {
      if (types.has(child.type)) visit(child, depth + 1, rules, out, limit);
    }
  }
}

/** `1-9` for a range, `4` for one line: the same shape a search result uses. */
export function formatLines(startLine: number, endLine: number): string {
  return startLine === endLine ? `${startLine}` : `${startLine}-${endLine}`;
}
