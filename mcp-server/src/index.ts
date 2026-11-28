import { startStdioServer } from './stdio.js';

startStdioServer().catch((err) => {
  console.error('[vectormotion-mcp] Fatal startup error:', err);
  process.exit(1);
});
