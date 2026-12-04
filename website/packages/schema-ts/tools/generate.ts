/**
 * CLI for the schema generator.
 *
 *   tsx tools/generate.ts           write src/generated/*
 *   tsx tools/generate.ts --check   exit 1 if src/generated/* is out of date
 */

import { relative } from 'node:path';
import { checkGenerated, writeGenerated } from '../src/generator.js';

const rel = (path: string) => relative(process.cwd(), path);

async function main(): Promise<void> {
  if (process.argv.includes('--check')) {
    const stale = await checkGenerated();
    if (stale.length > 0) {
      console.error('Generated files are out of date:');
      stale.forEach((path) => console.error(`  ${rel(path)}`));
      console.error('Run `pnpm --filter @portfolio-blog/schema-ts generate` and commit the result.');
      process.exit(1);
    }
    console.log('Generated files are up to date.');
    return;
  }

  const written = await writeGenerated();
  written.forEach((path) => console.log(`  -> ${rel(path)}`));
  console.log(`Generated ${written.length} changed files from website/schema/.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
