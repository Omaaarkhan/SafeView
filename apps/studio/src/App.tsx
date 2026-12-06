import { Activity, Moon, ScanLine, Sun } from 'lucide-react';
import { useState, type KeyboardEvent } from 'react';
import { Auditor } from './audit/Auditor';
import { Methodology } from './components/Methodology';
import { useTheme } from './components/useTheme';
import { LiveGuard } from './live/LiveGuard';

type Tab = 'live' | 'audit';

const TABS: ReadonlyArray<{ id: Tab; label: string; sub: string; icon: typeof Activity }> = [
  { id: 'live', label: 'Live Guard', sub: 'Split-screen, real time', icon: Activity },
  { id: 'audit', label: 'File Auditor', sub: 'Offline, local files', icon: ScanLine },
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
          <div className="brand__text">
            <span className="brand__name">SafeView Studio</span>
            <span className="brand__sub">Photosensitivity guard · v2</span>
          </div>
        </div>
        <div className="tabs" role="tablist" aria-label="Workspaces" onKeyDown={onTabKey}>
          {TABS.map(({ id, label, sub, icon: Icon }) => (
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
              <Icon size={15} strokeWidth={1.9} aria-hidden="true" />
              <span className="tab__label">{label}</span>
              <span className="tab__sub">{sub}</span>
            </button>
          ))}
        </div>
        <div className="topbar__end">
          <span className="engine-tag mono" title="Analysis runs in safeview-core.wasm">
            WASM · 48×27
          </span>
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
          Open-source analysis &amp; mitigation. Not a certified medical device. References: ITU-R BT.1702-3 · WCAG
          2.2 SC 2.3.1.
        </span>
        <span className="mono">MIT</span>
      </footer>
    </div>
  );
}
