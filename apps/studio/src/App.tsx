import { Activity, ArrowUpRight, Moon, ScanLine, Sun } from 'lucide-react';
import { useState, type KeyboardEvent } from 'react';
import { Auditor } from './audit/Auditor';
import { Methodology } from './components/Methodology';
import { useTheme } from './components/useTheme';
import { LiveGuard } from './live/LiveGuard';

type Tab = 'live' | 'audit';

const REPO_URL = 'https://github.com/Omaaarkhan/SafeView';

const TABS: ReadonlyArray<{ id: Tab; label: string; icon: typeof Activity }> = [
  { id: 'live', label: 'Live Guard', icon: Activity },
  { id: 'audit', label: 'File Auditor', icon: ScanLine },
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
        <div className="brand">
          <svg className="brand__mark" viewBox="0 0 32 32" aria-hidden="true">
            <rect width="32" height="32" rx="8" />
            <path d="M6 20h4l3-8 4 12 3-8h6" />
          </svg>
          <span className="brand__name">SafeView Studio</span>
        </div>

        <div className="tabs" role="tablist" aria-label="Workspaces" onKeyDown={onTabKey}>
          {TABS.map(({ id, label, icon: Icon }) => (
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
              <Icon size={14} strokeWidth={2} aria-hidden="true" />
              <span className="tab__label">{label}</span>
            </button>
          ))}
        </div>

        <div className="topbar__end">
          <a
            className="btn btn--ghost btn--sm topbar__link"
            href={REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            GitHub <ArrowUpRight size={13} aria-hidden="true" />
          </a>
          <button
            type="button"
            className="btn btn--icon btn--ghost"
            aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            onClick={toggleTheme}
          >
            {theme === 'dark' ? <Sun size={15} aria-hidden="true" /> : <Moon size={15} aria-hidden="true" />}
          </button>
        </div>
      </header>

      <main className="main">
        <div id="panel-live" role="tabpanel" aria-labelledby="tab-live" hidden={tab !== 'live'}>
          <LiveGuard active={tab === 'live'} />
        </div>
        <div id="panel-audit" role="tabpanel" aria-labelledby="tab-audit" hidden={tab !== 'audit'}>
          <Auditor />
        </div>
        <Methodology />
      </main>

      <footer className="footer">
        <span>
          Local-first open-source tool · Not a certified medical device · ITU-R BT.1702-3 &amp; WCAG 2.3.1
        </span>
        <span className="mono">MIT</span>
      </footer>
    </div>
  );
}
