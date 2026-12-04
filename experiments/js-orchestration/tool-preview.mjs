// Compatibility path; the shared runtime is authoritative.
export * from '../../runtime/js/cm-ai/tool-preview.mjs';
import path from 'node:path';
import {main} from '../../runtime/js/cm-ai/tool-preview.mjs';
import {isEntry} from '../../runtime/js/is-entry.mjs';
if(isEntry(import.meta.url))await main();
