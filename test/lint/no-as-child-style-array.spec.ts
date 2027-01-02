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

  const ui = `import { TabList, TabTrigger, Tabs } from "expo-router/ui"`

  it.each([
    ["Link.Trigger", `<Link.Trigger><A style={[a]} /></Link.Trigger>`, undefined],
    [
      "an aliased Link.Trigger",
      `<L.Trigger><A style={[a]} /></L.Trigger>`,
      `import { Link as L } from "expo-router"`,
    ],
    [
      "a namespaced Link.Trigger",
      `<R.Link.Trigger><A style={[a]} /></R.Link.Trigger>`,
      `import * as R from "expo-router"`,
    ],
    ["TabList asChild", `<TabList asChild><A style={[a]} /></TabList>`, ui],
    [
      "an aliased TabList asChild",
      `<List asChild><A style={[a]} /></List>`,
      `import { TabList as List } from "expo-router/ui"`,
    ],
  ])("reports %s", (_name, body, imports) => {
    expect(lint(body, imports)).toEqual(["styleArray"])
  })

  it.each([
    ["TabList without asChild", `<TabList><A style={[a]} /></TabList>`],
    ["TabTrigger asChild", `<TabTrigger name="a" asChild><A style={[a]} /></TabTrigger>`],
    // Its Slot receives the navigator content, never the element written here.
    ["Tabs asChild", `<Tabs asChild><A style={[a]} /></Tabs>`],
  ])("accepts %s", (_name, body) => {
    expect(lint(body, ui)).toEqual([])
  })

  it("accepts several children of Link.Trigger, which skip its Slot", () => {
    expect(lint(`<Link.Trigger><A style={[a]} /><B /></Link.Trigger>`)).toEqual([])
  })

  it.each([
    ["a parameter", `({ Link }) => <Link asChild><A style={[a]} /></Link>`],
    [
      "a local component",
      `() => { const Link = Other; return <Link asChild><A style={[a]} /></Link> }`,
    ],
    ["a namespace member", `({ Link }) => <Link.Trigger><A style={[a]} /></Link.Trigger>`],
  ])("ignores a Link shadowed by %s", (_name, body) => {
    expect(lint(body)).toEqual([])
  })

  it("follows the import inside a nested scope", () => {
    expect(lint(`() => { const x = 1; return <Link asChild><A style={[a]} /></Link> }`)).toEqual([
      "styleArray",
    ])
  })

  it("reads an inline children prop, unless nested children replace it", () => {
    expect(lint(`<Link asChild children={<A style={[a]} />} />`)).toEqual(["styleArray"])
    expect(lint(`<Link asChild children={on ? <A style={[a]} /> : <B />}>\n</Link>`)).toEqual([
      "styleArray",
    ])
    expect(lint(`<Link asChild children={<A style={[a]} />}><B /></Link>`)).toEqual([])
  })

  it("ignores a Link from another module", () => {
    expect(lint(`<Link asChild><A style={[a]} /></Link>`, `import { Link } from "./link"`)).toEqual(
      [],
    )
  })
})
