/** The subset of an ESTree node the rule reads. Oxlint and ESLint both provide it. */
export interface LintNode {
  type: string
  [key: string]: unknown
}

interface LintScope {
  set: Map<string, { defs: { type: string; node: LintNode; parent?: LintNode | null }[] }>
  upper: LintScope | null
}

export interface LintRuleContext {
  sourceCode: { getScope(node: LintNode): LintScope }
  report(descriptor: { node: LintNode; messageId: string }): void
}

/** Components of expo-router whose child goes through its Slot, and when it does. */
const SLOT_COMPONENTS = new Map<string, "always" | "asChild">([
  ["expo-router:Link", "asChild"],
  ["expo-router:Link.Trigger", "always"],
  ["expo-router/ui:TabList", "asChild"],
])

const TRANSPARENT_WRAPPERS = new Set([
  "JSXExpressionContainer",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "ParenthesizedExpression",
])

/** Every expression `node` can evaluate to, seen through casts, conditions and fallbacks. */
function possibleValues(node: LintNode): LintNode[] {
  if (TRANSPARENT_WRAPPERS.has(node.type)) {
    return possibleValues(node.expression as LintNode)
  }
  if (node.type === "ConditionalExpression") {
    return [node.consequent, node.alternate].flatMap((branch) => possibleValues(branch as LintNode))
  }
  if (node.type === "LogicalExpression") {
    return [node.left, node.right].flatMap((branch) => possibleValues(branch as LintNode))
  }
  return [node]
}

function findAttribute(element: LintNode, name: string): LintNode | undefined {
  const { attributes } = element.openingElement as { attributes: LintNode[] }
  return attributes.find(
    (attribute) => attribute.type === "JSXAttribute" && (attribute.name as LintNode).name === name,
  )
}

function isEnabled(attribute: LintNode | undefined): boolean {
  if (!attribute) return false
  const value = attribute.value as LintNode | null
  return !value || possibleValues(value).some((candidate) => candidate.value !== false)
}

function isRendered(child: LintNode): boolean {
  if (child.type === "JSXText") return !/^\s*\n\s*$/.test(child.value as string)
  return (
    child.type !== "JSXExpressionContainer" ||
    (child.expression as LintNode).type !== "JSXEmptyExpression"
  )
}

/** The elements the Slot can receive. It only takes a single child. */
function possibleChildren(element: LintNode): LintNode[] {
  const nested = (element.children as LintNode[]).filter(isRendered)
  const prop = findAttribute(element, "children")?.value as LintNode | null | undefined
  // Nested children win over the `children` prop.
  const [child, ...others] = nested.length > 0 || !prop ? nested : [prop]
  return child && others.length === 0 ? possibleValues(child) : []
}

/** `<Router.Link.Trigger>` as `["Router", "Link", "Trigger"]`. */
function readNamePath(name: LintNode): string[] {
  if (name.type === "JSXMemberExpression") {
    return [...readNamePath(name.object as LintNode), ...readNamePath(name.property as LintNode)]
  }
  return name.type === "JSXIdentifier" ? [name.name as string] : []
}

/** What a JSX name refers to, as `module:Export.Member`, when its binding is an import. */
function resolveImport(element: LintNode, context: LintRuleContext): string | undefined {
  const [root, ...members] = readNamePath((element.openingElement as LintNode).name as LintNode)
  if (root === undefined) return undefined
  let scope: LintScope | null = context.sourceCode.getScope(element)
  while (scope && !scope.set.has(root)) scope = scope.upper
  const definition = scope?.set.get(root)?.defs[0]
  if (definition?.type !== "ImportBinding" || !definition.parent) return undefined
  const { type, imported } = definition.node as LintNode & { imported?: LintNode }
  const path = type === "ImportNamespaceSpecifier" ? members : [imported?.name, ...members]
  return `${String((definition.parent.source as LintNode).value)}:${path.join(".")}`
}

export const noAsChildStyleArray = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow an array `style` on an element that the Slot of expo-router clones.",
    },
    messages: {
      styleArray:
        "This element goes through the Slot of expo-router, which throws on an array style in development. Use StyleSheet.flatten([...]).",
    },
    schema: [],
  },
  create(context: LintRuleContext) {
    return {
      JSXElement(node: LintNode) {
        const usage = SLOT_COMPONENTS.get(resolveImport(node, context) ?? "")
        if (!usage || (usage === "asChild" && !isEnabled(findAttribute(node, "asChild")))) return

        for (const child of possibleChildren(node)) {
          if (child.type !== "JSXElement") continue
          const value = findAttribute(child, "style")?.value as LintNode | null | undefined
          if (!value) continue
          for (const style of possibleValues(value)) {
            if (style.type === "ArrayExpression") {
              context.report({ node: style, messageId: "styleArray" })
            }
          }
        }
      },
    }
  },
}
