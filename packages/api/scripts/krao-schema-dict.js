// Krao: with the net.krao.* lexicons, the type that `tsc` (7) infers for
// `schemaDict` in the generated ./src/client/lexicons.ts is too long to write
// into the declaration file (TS7056). Give it an explicit type: nothing reads
// the literal keys of `schemaDict`, other than this file's own `schemas`.

import { readFileSync, writeFileSync } from 'node:fs'

const file = new URL('../src/client/lexicons.ts', import.meta.url)
const source = readFileSync(file, 'utf8')

const from = 'export const schemaDict = {'
const to = 'export const schemaDict: Record<string, LexiconDoc> = {'

if (source.includes(to)) process.exit(0)
if (!source.includes(from)) {
  throw new Error(`Unexpected ${file.pathname}: no "${from}"`)
}

writeFileSync(file, source.replace(from, to))
