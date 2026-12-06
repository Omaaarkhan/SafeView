export function Methodology({ index = '02' }: { index?: string }) {
  return (
    <details className="drawer" data-testid="methodology">
      <summary className="drawer__summary">
        <span className="drawer__toggle" aria-hidden="true" />
        <span className="drawer__num">{index}</span>
        <span className="drawer__title">SPEC</span>
        <span className="drawer__meta">ITU-R BT.1702-3 · WCAG 2.3.1 · 48×27 · LOCAL WASM</span>
      </summary>
      <div className="drawer__body">
        <dl className="spec-grid">
          <div>
            <dt>GRID</dt>
            <dd>48×27 linear Rec. 709 luminance + CIE 1976 UCS red</dd>
          </div>
          <div>
            <dt>THRESHOLDS</dt>
            <dd>STD: &gt;3/s · ≥25% · ΔY≥0.10 · STRICT: &gt;2/s · ≥20% · ΔY≥0.07</dd>
          </div>
          <div>
            <dt>MITIGATION</dt>
            <dd>250–600ms lookahead · WebGL2 Smart Damp · lockstep audio delay</dd>
          </div>
          <div>
            <dt>SCOPE</dt>
            <dd>100% in-browser · zero uploads · not a certified medical device</dd>
          </div>
        </dl>
      </div>
    </details>
  );
}
