import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startImageHttpServer } from './httpServer.js';
import { startImageStdioServer } from './stdio.js';

export { startImageHttpServer, startImageStdioServer };

const isDirectEntry = Boolean(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url);
if (isDirectEntry) {
  const mode = process.argv.includes('--http') || process.env.MCP_TRANSPORT === 'http' ? 'http' : 'stdio';
  if (mode === 'http') {
    startImageHttpServer().catch((err) => { console.error(err); process.exit(1); });
  } else {
    startImageStdioServer().catch((err) => { console.error(err); process.exit(1); });
  }
}
