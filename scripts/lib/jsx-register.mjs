// Lets Node load core's components, which are written in JSX inside .js files (issue 556). The suites drive the real
// component classes with no browser, so `pnpm run test` registers this hook with --import; it compiles each module
// under core/app and core/kit (never a vendored build) with the same esbuild JSX transform scripts/gen-page-bundle.mjs
// uses, so a test runs exactly the code the page bundle holds.
import { register } from 'node:module';

register('./jsx-hooks.mjs', import.meta.url);
