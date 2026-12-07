import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@bike4mind/status-ui/styles.css';
import { App } from './App';

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}
