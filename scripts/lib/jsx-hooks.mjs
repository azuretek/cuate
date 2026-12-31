// The load hook scripts/lib/jsx-register.mjs registers (issue 556).
import { transform } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const owned = (file) => {
  const rel = path.relative(root, file).split(path.sep).join('/');
  return /^core\/(?:app|kit)\//.test(rel) && !rel.startsWith('core/kit/vendor/') && rel.endsWith('.js');
};

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (!url.startsWith('file:') || !owned(fileURLToPath(url))) return result;
  const source = String(result.source);
  if (!source.includes('<')) return result;
  const { code } = await transform(source, { loader: 'jsx', jsx: 'automatic', format: 'esm', sourcefile: fileURLToPath(url), sourcemap: 'inline' });
  return { ...result, format: 'module', source: code, shortCircuit: true };
}
