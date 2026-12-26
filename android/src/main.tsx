import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RootBoundary } from './components/ErrorBoundary';
import { installInsets } from './lib/android';
import './styles.css';
import Herdr from './direct/Herdr';

installInsets();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RootBoundary><Herdr /></RootBoundary>
  </StrictMode>,
);
