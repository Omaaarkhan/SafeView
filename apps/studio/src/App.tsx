import { useState, type KeyboardEvent } from 'react';
import { Auditor } from './audit/Auditor';
import { Methodology } from './components/Methodology';
import { useTheme } from './components/useTheme';
import { LiveGuard } from './live/LiveGuard';

type Tab = 'live' | 'audit';

const REPO_URL = 'https://github.com/Omaaarkhan/SafeView';

const TABS: ReadonlyArray<{ id: Tab; num: string; label: string }> = [
  { id: 'live', num: '01', label: 'Live Guard' },
  { id: 'audit', num: '02', label: 'File Auditor' },
];

export function App() {
  const [tab, setTab] = useState<Tab>('live');
  const [theme, toggleTheme] = useTheme();

  const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const index = TABS.findIndex((t) => t.id === tab);
    const next = TABS[(index + (event.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length];
    setTab(next.id);
    document.getElementById(`tab-${next.id}`)?.focus();
  };

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar__inner">
          <div className="brand">
            <span className="brand__glyph" aria-hidden="true">
              ▁▄█▄▁→▄▄▄
            </span>
            <span className="brand__name">SAFEVIEW</span>
          </div>

          <div className="tabs" role="tablist" aria-label="Workspaces" onKeyDown={onTabKey}>
            {TABS.map(({ id, num, label }) => (
              <button
                key={id}
                id={`tab-${id}`}
                type="button"
                role="tab"
                className="tab"
                aria-selected={tab === id}
                aria-controls={`panel-${id}`}
                tabIndex={tab === id ? 0 : -1}
                onClick={() => setTab(id)}
              >
                <span className="tab__num" aria-hidden="true">
                  {num}
                </span>
                <span className="tab__label">{label}</span>
              </button>
            ))}
          </div>

          <div className="topbar__end">
            <a className="topbar__link" href={REPO_URL} target="_blank" rel="noopener noreferrer">
              SRC ↗
            </a>
            <button
              type="button"
              className="btn btn--sm"
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              onClick={toggleTheme}
            >
              {theme === 'dark' ? '◐ INVERT' : '◑ INVERT'}
            </button>
          </div>
        </div>
      </header>

      <main className="main">
        <div id="panel-live" role="tabpanel" aria-labelledby="tab-live" hidden={tab !== 'live'}>
          <LiveGuard active={tab === 'live'} />
        </div>
        <div id="panel-audit" role="tabpanel" aria-labelledby="tab-audit" hidden={tab !== 'audit'}>
          <Auditor />
        </div>

        <Methodology index={tab === 'live' ? '02' : '01'} />
      </main>

      <footer className="footer">
        <div className="footer__inner">
          <span>ITU-R BT.1702-3 · WCAG 2.3.1 · 14KB WASM · LOCAL ONLY · NOT MEDICAL</span>
          <span>MIT</span>
        </div>
      </footer>
    </div>
  );
}
