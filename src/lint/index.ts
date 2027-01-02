import { fileURLToPath } from "node:url"

import plugin from "./plugin.js"

const PLUGIN_NAME = "lyrolab-mobile"

const rules: Record<string, "error"> = {
  [`${PLUGIN_NAME}/no-as-child-style-array`]: "error",
}

/** The Oxlint `jsPlugins` entry. Oxlint resolves it from the consuming project, so the path is absolute. */
export const lyrolabMobilePlugin = {
  name: PLUGIN_NAME,
  specifier: fileURLToPath(new URL("./plugin.js", import.meta.url)),
}

/** Oxlint preset: add it to `extends`. */
export const lyrolabMobileOxlint = {
  jsPlugins: [lyrolabMobilePlugin],
  rules,
}

/** ESLint flat config preset: add it to the config array. */
export const lyrolabMobileEslint = {
  name: PLUGIN_NAME,
  plugins: { [PLUGIN_NAME]: plugin },
  rules,
}
