import './lib/csrf-init'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
// Shared ObiLabs theme variables (light/dark bases, accents). Load first:
// every Helios stylesheet below reads them.
import '@obilabs/ui-foundation/themes.css'
import './index.css'
import './styles/tokens.css'  // Design tokens - must load before themes
import './styles/themes.css'
import './styles/cards.css'
import App from './App.tsx'
import { ErrorBoundary } from './ErrorBoundary.tsx'
import { themeService } from './services/theme.service'


// Initialize theme system after DOM is ready
if (typeof window !== 'undefined') {
  themeService.init();
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
