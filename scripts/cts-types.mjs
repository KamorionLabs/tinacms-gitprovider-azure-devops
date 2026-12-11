// Copy the ESM declarations next to the CJS build (index.d.cts, codec.d.cts) and point the
// relative imports at the .cjs files, so `require` consumers get types under NodeNext.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'

for (const file of readdirSync('dist').filter(f => f.endsWith('.d.ts'))) {
  const src = readFileSync(`dist/${file}`, 'utf8').replace(/from '(\.\/[^']+)\.js'/g, "from '$1.cjs'")
  writeFileSync(`dist/${file.replace(/\.d\.ts$/, '.d.cts')}`, src)
}
