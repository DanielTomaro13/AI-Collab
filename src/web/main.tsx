import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/app.css';
import './styles/work.css';
import './styles/find.css';
import './styles/again.css';
import './styles/teams.css';
import './styles/changes.css';
import './styles/library.css';
import './styles/workflows.css';
import './styles/schedules.css';
import './styles/connections.css';
import './styles/linked.css';
import './styles/ais.css';
import './styles/memory.css';
import './styles/machines.css';
import { App } from './App.js';
import { BrokenApp, ErrorBoundary } from './components/ErrorBoundary.js';

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root container #root not found.');
}

// Safari may do waiting work, such as handling an answer of the server, after text was entered but
// before React hears of it. React then puts the old text back, and the new one is lost. With a
// listener for the moment before, that work is done while the old text is still right.
document.addEventListener('beforeinput', () => {}, { capture: true, passive: true });

createRoot(rootEl).render(
  <StrictMode>
    <ErrorBoundary fallback={<BrokenApp />}>
      <App />
    </ErrorBoundary>
  </StrictMode>
);
