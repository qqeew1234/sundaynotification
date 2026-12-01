import { StrictMode } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import App from './App.tsx';
import './styles/base.css';
import './styles/layout.css';

const root = document.getElementById('root')!;
const initialData = document.getElementById('initial-page');
if (initialData?.textContent) {
  try {
    window.__INITIAL_PAGE__ = JSON.parse(initialData.textContent) as NonNullable<typeof window.__INITIAL_PAGE__>;
  } catch {
    window.__INITIAL_PAGE__ = undefined;
  }
}

const app = (
  <StrictMode>
    <App initialPage={window.__INITIAL_PAGE__} />
  </StrictMode>
);

if (root.dataset.serverRendered === 'true') {
  hydrateRoot(root, app);
} else {
  createRoot(root).render(app);
}
