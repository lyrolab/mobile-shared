/** The subset of an ESTree node the rule reads. Oxlint and ESLint both provide it. */
export interface LintNode {
  type: string
  [key: string]: unknown
}

export interface LintRuleContext {
  report(descriptor: { node: LintNode; messageId: string }): void
}

const ROUTER_MODULE = "expo-router"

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

export const noAsChildStyleArray = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow an array `style` on the direct child of `<Link asChild>` from expo-router.",
    },
    messages: {
      styleArray:
        "The child of <Link asChild> cannot take an array style: the Slot of expo-router throws on it in development. Use StyleSheet.flatten([...]).",
    },
    schema: [],
  },
  create(context: LintRuleContext) {
    const linkNames = new Set<string>()
    const namespaceNames = new Set<string>()

    function isRouterLink(name: LintNode): boolean {
      if (name.type === "JSXIdentifier") return linkNames.has(name.name as string)
      if (name.type !== "JSXMemberExpression") return false
      const object = name.object as LintNode
      const property = name.property as LintNode
      return (
        object.type === "JSXIdentifier" &&
        namespaceNames.has(object.name as string) &&
        property.name === "Link"
      )
    }

    return {
      ImportDeclaration(node: LintNode) {
        if ((node.source as LintNode).value !== ROUTER_MODULE) return
        for (const specifier of node.specifiers as LintNode[]) {
          const local = (specifier.local as LintNode).name as string
          if (specifier.type === "ImportNamespaceSpecifier") namespaceNames.add(local)
          const imported = specifier.imported as LintNode | undefined
          if (imported?.name === "Link") linkNames.add(local)
        }
      },
      JSXElement(node: LintNode) {
        const { name } = node.openingElement as { name: LintNode }
        if (!isRouterLink(name) || !isEnabled(findAttribute(node, "asChild"))) return

        for (const child of (node.children as LintNode[]).flatMap(possibleValues)) {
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
