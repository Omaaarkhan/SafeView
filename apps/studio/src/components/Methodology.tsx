import { ChevronDown } from 'lucide-react';

export function Methodology() {
  return (
    <details className="drawer" data-testid="methodology">
      <summary className="drawer__summary">
        <span className="drawer__title">Methodology &amp; scope</span>
        <span className="drawer__meta">ITU-R BT.1702-3 · WCAG 2.3.1 · 100% local WebAssembly</span>
        <ChevronDown size={15} className="drawer__chev" aria-hidden="true" />
      </summary>
      <div className="drawer__body">
        <div className="methodology__grid">
          <div>
            <h3>What is measured</h3>
            <p>
              Each frame is downsampled to a 48×27 grid in linear light (Rec. 709 luminance). A tile records a
              transition when relative luminance swings by at least <b>10%</b> and the darker state is below{' '}
              <b>0.80</b> (ITU-R BT.1702-3 / WCAG 2.3.1). Saturated-red transitions are tracked separately in CIE 1976
              UCS chromaticity.
            </p>
          </div>
          <div>
            <h3>When it is a hazard</h3>
            <p>
              Transitions count only when spatially coherent over at least <b>25%</b> of the screen (or a dense 24×14
              local region). More than <b>3 flashes</b> in any 1-second window triggers mitigation. <b>Strict</b>{' '}
              tightens limits to 7%, 20% and &gt;2 flashes/s.
            </p>
          </div>
          <div>
            <h3>How mitigation works</h3>
            <p>
              Frames wait in a 250–600 ms lookahead ring buffer so hazards are seen before reaching the display. Smart
              Damp clamps luminance slew rate relative to the pre-hazard anchor; Soft Dim and Blackout reduce gain.
              Audio delays in lockstep for lip sync.
            </p>
          </div>
          <div>
            <h3>Scope &amp; limits</h3>
            <p>
              SafeView is an open-source tool and <b>not a certified medical device</b>. It does not replace formal
              broadcast compliance testing (Harding FPA / Ofcom), and does not model HDR, viewing distance, or display
              nits. Everything runs locally in your browser.
            </p>
          </div>
        </div>
      </div>
    </details>
  );
}
