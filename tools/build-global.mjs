// Builds client/net-client.global.js: the same SDK as net-client.js, but as a
// classic script that exposes window.SSNetClient for the game's WebView page.
import { readFile, writeFile } from 'node:fs/promises';

const src = await readFile(new URL('../client/net-client.js', import.meta.url), 'utf8');
const body = src
  .replace(/^export\s+class\s+/gm, 'class ')
  .replace(/^export\s+function\s+/gm, 'function ')
  .replace(/^export\s+const\s+/gm, 'const ')
  .replace(/^export\s+default\s+/gm, 'const __default = ');

const out = `/* generated from net-client.js by tools/build-global.mjs — do not edit by hand */
(function () {
'use strict';
${body}
window.SSNetClient = NetClient;
window.SSNetQualityBars = qualityBars;
window.SSNetDefaultUrl = defaultUrl;
})();
`;
await writeFile(new URL('../client/net-client.global.js', import.meta.url), out);
console.log('wrote client/net-client.global.js', out.length, 'bytes');
