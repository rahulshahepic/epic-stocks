import { readFileSync } from 'node:fs'
import { compensationRows } from './src/app/pages/compensation-results.ts'

const input: Parameters<typeof compensationRows> = JSON.parse(readFileSync(0, 'utf8'))
process.stdout.write(JSON.stringify(compensationRows(...input)))
