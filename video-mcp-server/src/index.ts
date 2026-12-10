import { startVideoStdioServer } from './stdio.js';

startVideoStdioServer().catch((err) => {
  console.error('[vectormotion-video] Fatal startup error:', err);
  process.exit(1);
});
