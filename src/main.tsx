import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerServiceWorker } from './swUpdate';
import { App } from './App';
import './styles.css';
import { applyTheme, loadTheme } from './components/settings/SettingsSection';

applyTheme(loadTheme());

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Offline app shell (production builds only). The service worker caches the
// application's own static files — never transferred files.
// V9.2: updates wait for the user (src/swUpdate.ts, src/sw-template.js).
if (import.meta.env.PROD && 'serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => registerServiceWorker());
}
