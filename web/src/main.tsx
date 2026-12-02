import React from 'react';
import ReactDOM from 'react-dom/client';
import 'katex/dist/katex.min.css';
import './styles.css';
import { App } from './App';

// Offline shell + read cache. Registered in production only so `vite dev`
// keeps its normal HMR behaviour.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  const base = import.meta.env.BASE_URL;
  window.addEventListener('load', () => {
    void navigator.serviceWorker
      .register(`${base}sw.js?v=${__BUILD_ID__}`, { scope: base })
      .catch(() => {
        /* offline support is a progressive enhancement */
      });
  });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
