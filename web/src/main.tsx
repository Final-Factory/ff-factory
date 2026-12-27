import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { holdBarsWhilePressed } from './holdBars';
import { warmPanels } from './lazyPanel';
import { boot } from './store';
import './styles.css';
import { lockViewport } from './viewport';

void boot();
lockViewport();
holdBarsWhilePressed();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
warmPanels();
