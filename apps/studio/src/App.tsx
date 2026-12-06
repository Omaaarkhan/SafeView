import { useState } from 'react';
import { Auditor } from './audit/Auditor';
import { useTheme } from './components/useTheme';
import { LiveGuard } from './live/LiveGuard';

type View = 'live' | 'file';

const REPO_URL = 'https://github.com/Omaaarkhan/SafeView';

export function App() {
  const [view, setView] = useState<View>('file');
  const [theme, toggleTheme] = useTheme();

  return (
    <div className="app">
      <header className="top">
        <span className="top__name">safeview</span>
        <nav className="group" aria-label="Sections">
          <button type="button" id="tab-audit" className="key" aria-pressed={view === 'file'} onClick={() => setView('file')}>
            check a video
          </button>
          <button type="button" id="tab-live" className="key" aria-pressed={view === 'live'} onClick={() => setView('live')}>
            see the guard
          </button>
          <a className="key" href={REPO_URL} target="_blank" rel="noopener noreferrer">
            source
          </a>
          <button
            type="button"
            className="key key--icon"
            aria-label={theme === 'dark' ? 'Switch to black on white' : 'Switch to white on black'}
            data-testid="invert-toggle"
            onClick={toggleTheme}
          >
            <svg viewBox="0 0 12 12" aria-hidden="true">
              <path d="M6 0a6 6 0 1 0 0 12A6 6 0 0 0 6 0zm0 1.5v9a4.5 4.5 0 0 1 0-9z" />
            </svg>
          </button>
        </nav>
      </header>

      <main id="panel-audit" className="view" hidden={view !== 'file'}>
        <Auditor theme={theme} />
      </main>
      <main id="panel-live" className="view" hidden={view !== 'live'}>
        <LiveGuard active={view === 'live'} theme={theme} />
      </main>
    </div>
  );
}
