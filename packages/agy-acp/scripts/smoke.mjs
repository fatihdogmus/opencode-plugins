// Package-specific smoke checks, run by scripts/release/smoke.mjs with the installed package's directory.
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"

const installed = process.argv[2]
const entry = pathToFileURL(`${installed}/dist/index.js`).href
const catalog = pathToFileURL(`${installed}/dist/src/catalog.js`).href

execFileSync(
    process.execPath,
    [
        "--input-type=module",
        "-e",
        `const { default: plugin } = await import(${JSON.stringify(entry)}); if (plugin.id !== "agy-acp" || typeof plugin.setup !== "function") throw new Error("Invalid plugin entrypoint");`,
    ],
    { stdio: "inherit" },
)
execFileSync(
    process.execPath,
    [
        "--input-type=module",
        "-e",
        `const { groupCatalog, parseAgyModels } = await import(${JSON.stringify(catalog)}); const models = groupCatalog(parseAgyModels("gemini-4-neon-low\\tGemini 4 Neon (Low)\\ngemini-4-neon-high\\tGemini 4 Neon (High)\\n")); if (models.length !== 1 || models[0].id !== "gemini-4-neon" || models[0].variants.join() !== "low,high") throw new Error("Catalog grouping failed");`,
    ],
    { stdio: "inherit" },
)
console.log("agy-acp imports and groups agy's models without TypeScript tooling or install scripts")
