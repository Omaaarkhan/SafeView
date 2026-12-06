import { useEffect, useRef, type KeyboardEvent } from 'react';

interface FlashGateProps {
  /** `demo`: about to start playback. `reveal`: about to show unprotected video. */
  kind: 'demo' | 'reveal';
  /** Flash rate of the current scenario, 0 when it does not flash. */
  flashHz: number;
  onSafe?: () => void;
  onRaw: () => void;
  onCancel: () => void;
}

/** Full-screen stop before anything flashes. Nothing plays until the viewer chooses. */
export function FlashGate({ kind, flashHz, onSafe, onRaw, onCancel }: FlashGateProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const firstRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    firstRef.current?.focus();
    return () => previous?.focus?.();
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
      return;
    }
    if (event.key !== 'Tab') return;
    const buttons = Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? []);
    if (buttons.length === 0) return;
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const demo = kind === 'demo';
  return (
    <div
      ref={rootRef}
      className="gate"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="gate-title"
      aria-describedby="gate-body"
      data-testid="flash-warning"
      onKeyDown={onKeyDown}
    >
      <div className="gate__inner">
        <h2 id="gate-title" className="gate__title">
          {demo ? 'This demo flashes.' : 'Show the unprotected video?'}
        </h2>
        <p id="gate-body" className="gate__body">
          {demo
            ? 'It plays strobing video at up to 10 flashes a second. That can trigger seizures in people with photosensitive epilepsy. The guarded view takes the flashing out.'
            : `It flashes${flashHz > 0 ? ` ${flashHz} times a second` : ''} with nothing in the way. That can trigger seizures in people with photosensitive epilepsy.`}
        </p>
        <div className="gate__actions">
          {demo ? (
            <>
              <button ref={firstRef} type="button" className="button button--solid" data-testid="warning-continue-safe" onClick={onSafe}>
                Play the guarded view only
              </button>
              <button type="button" className="button" data-testid="warning-continue-raw" onClick={onRaw}>
                Play it next to the unprotected video
              </button>
              <button type="button" className="button button--quiet" data-testid="warning-cancel" onClick={onCancel}>
                Go back
              </button>
            </>
          ) : (
            <>
              <button ref={firstRef} type="button" className="button button--solid" data-testid="warning-cancel" onClick={onCancel}>
                Keep it hidden
              </button>
              <button type="button" className="button" data-testid="warning-continue-raw" onClick={onRaw}>
                Show the unprotected video
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
