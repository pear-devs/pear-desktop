import fs from 'node:fs';
import path from 'node:path';
import { transformWithOxc } from 'vite';

// Use the project's existing transformer instead of a Node-version-specific
// stripTypeScriptTypes export. Keep these real production modules in the tests.
export async function getGaplessModules() {
  const root = path.resolve(import.meta.dirname, '../..');
  const modules: Record<string, string> = {};
  for (const name of [
    'audio-graph',
    'ump',
    'waveform',
    'stream',
    'controller',
    'gapless-ump',
    'gapless-audio',
    'gapless-regression',
    'gapless-cleanup',
    'gapless-startup',
  ]) {
    const filename = name.startsWith('gapless-')
      ? path.join(root, 'tests/fixtures', name + '.ts')
      : path.join(root, 'src/plugins/gapless-playback', name + '.ts');
    let { code } = await transformWithOxc(
      fs.readFileSync(filename, 'utf8'),
      filename,
    );
    for (const [dependency, url] of Object.entries(modules)) {
      code = code
        .replaceAll(`'./${dependency}'`, JSON.stringify(url))
        .replaceAll(`"./${dependency}"`, JSON.stringify(url));
    }
    modules[name] =
      'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
  }
  return modules;
}
