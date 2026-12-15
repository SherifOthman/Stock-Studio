import { createRoot } from 'react-dom/client';
import './index.css';

async function start() {
  const params = new URLSearchParams(window.location.search);
  const Page = params.get('renderRunner') === '1'
    ? (await import('./video/VideoRenderRunnerPage')).VideoRenderRunnerPage
    : params.get('renderImageRunner') === '1'
      ? (await import('./image/ImageRenderRunnerPage')).ImageRenderRunnerPage
      : (await import('./App')).default;
  createRoot(document.getElementById('root')!).render(<Page />);
}

void start().catch(error => {
  console.error('Studio startup failed', error);
  document.getElementById('root')!.textContent = 'Studio failed to load. Check the local server and reload.';
});
