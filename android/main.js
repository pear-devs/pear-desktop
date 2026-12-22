import './platform.js';
import {rendererPlugins,allPlugins} from 'virtual:plugins';
import {getAllLoadedRendererPlugins} from '../src/loader/renderer';
import {start} from './platform.js';

const registry = awaitRegistry();
async function awaitRegistry() {
  const [plugins, stubs] = await Promise.all([rendererPlugins(),allPlugins()]);
  start(plugins,stubs,getAllLoadedRendererPlugins);
  await import('../src/renderer');
}
registry.catch(error=>{console.error(error);window.pearFailure=String(error)});
