import { fitCycle } from './core.js';
onmessage = ({ data }) => postMessage({ id: data.id, model: fitCycle(data.samples) });
