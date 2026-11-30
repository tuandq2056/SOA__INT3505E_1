import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

createRoot(document.getElementById('root')!).render(
  <StrictMode><main><h1>WebChat</h1><p>React + TypeScript + Vite</p></main></StrictMode>,
);
