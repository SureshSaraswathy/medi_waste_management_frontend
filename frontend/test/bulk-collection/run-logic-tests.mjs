// Compiles the Bulk Collection logic and service (TypeScript) to a scratch folder and runs logic.test.mjs against it.
//   node frontend/test/bulk-collection/run-logic-tests.mjs <scratch folder>
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const frontend = path.resolve(here, '../..');
const scratch = path.resolve(process.argv[2] || path.join(process.env.TEMP || '.', 'bulk-logic-dist'));
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });

// import.meta.env only exists under Vite: the service only needs API_BASE_URL, so the compiled copy gets a fixed one.
const tsc = path.join(frontend, 'node_modules/typescript/bin/tsc');
const files = ['src/utils/bulkCollectionLogic.ts', 'src/services/bulkCollectionService.ts', 'src/services/apiBaseUrl.ts', 'src/utils/hcfDetailsCache.ts', 'src/utils/companyLabel.ts', 'src/utils/bulkBatchHistory.ts'].map((f) => path.join(frontend, f));
const r = spawnSync(process.execPath, [tsc, ...files, '--outDir', scratch, '--rootDir', path.join(frontend, 'src'), '--module', 'es2022', '--target', 'es2022', '--moduleResolution', 'bundler', '--skipLibCheck', '--lib', 'es2022,dom', '--types', 'node', '--typeRoots', path.join(frontend, 'node_modules/@types'), '--strict'], { encoding: 'utf8' });
if (r.status !== 0 && !/apiBaseUrl/.test(r.stdout + r.stderr)) {
  console.error(r.stdout || r.stderr);
}
const apiBase = path.join(scratch, 'services/apiBaseUrl.js');
writeFileSync(apiBase, "export const API_BASE_URL = 'http://localhost:3000/api/v1';\n");
// ES modules in the scratch folder need a package.json and explicit extensions
writeFileSync(path.join(scratch, 'package.json'), '{"type":"module"}');
const svc = path.join(scratch, 'services/bulkCollectionService.js');
writeFileSync(svc, readFileSync(svc, 'utf8').replace("from './apiBaseUrl'", "from './apiBaseUrl.js'"));
const hist = path.join(scratch, 'utils/bulkBatchHistory.js');
writeFileSync(hist, readFileSync(hist, 'utf8').replace("from './bulkCollectionLogic'", "from './bulkCollectionLogic.js'"));

const run = spawnSync(process.execPath, [path.join(here, 'logic.test.mjs')], { env: { ...process.env, LOGIC_DIST: scratch }, stdio: 'inherit' });
process.exit(run.status ?? 1);
