import { Linter } from "eslint"
import { parser } from "typescript-eslint"
import { describe, expect, it } from "vitest"

import { lyrolabMobileEslint } from "../../src/lint/index.js"

function lint(body: string, imports = `import { Link } from "expo-router"`) {
  const config = [
    { files: ["**/*.tsx"], languageOptions: { parser } },
    lyrolabMobileEslint,
  ] as unknown as Linter.Config[]
  return new Linter()
    .verify(`${imports}\nconst screen = ${body}`, config, "screen.tsx")
    .map(({ ruleId, messageId }) => messageId ?? ruleId)
}

describe("no-as-child-style-array", () => {
  it.each([
    ["an array", `<Link href="/" asChild><Pressable style={[a, b]} /></Link>`],
    ["asChild={true}", `<Link asChild={true}><Pressable style={[a]} /></Link>`],
    ["asChild={condition}", `<Link asChild={on}><Pressable style={[a]} /></Link>`],
    ["a conditional array", `<Link asChild><Pressable style={on ? [a, b] : a} /></Link>`],
    ["a cast array", `<Link asChild><Pressable style={[a] as ViewStyle} /></Link>`],
    ["a fallback array", `<Link asChild><Pressable style={style ?? [a]} /></Link>`],
    ["a conditional child", `<Link asChild>{on ? <A style={[a]} /> : <B />}</Link>`],
  ])("reports %s", (_name, body) => {
    expect(lint(body)).toEqual(["styleArray"])
  })

  it.each([
    ["an alias", `import { Link as RouterLink } from "expo-router"`, "RouterLink"],
    ["a namespace", `import * as Router from "expo-router"`, "Router.Link"],
  ])("follows %s", (_name, imports, name) => {
    expect(lint(`<${name} asChild><View style={[a]} /></${name}>`, imports)).toEqual(["styleArray"])
  })

  it.each([
    ["StyleSheet.flatten", `<Link asChild><A style={StyleSheet.flatten([a, b])} /></Link>`],
    ["an object", `<Link asChild><A style={{ flex: 1 }} /></Link>`],
    ["a reference", `<Link asChild><A style={styles.row} /></Link>`],
    ["a child without style", `<Link asChild><A /></Link>`],
    ["a Link without asChild", `<Link href="/"><A style={[a]} /></Link>`],
    ["asChild={false}", `<Link asChild={false}><A style={[a]} /></Link>`],
    ["a deeper descendant", `<Link asChild><A><B style={[a]} /></A></Link>`],
  ])("accepts %s", (_name, body) => {
    expect(lint(body)).toEqual([])
  })

  it("ignores a Link from another module", () => {
    expect(lint(`<Link asChild><A style={[a]} /></Link>`, `import { Link } from "./link"`)).toEqual(
      [],
    )
  })
})
