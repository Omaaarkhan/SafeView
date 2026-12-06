export function Methodology() {
  return (
    <section className="methodology" aria-labelledby="methodology-title" data-testid="methodology">
      <h2 id="methodology-title" className="eyebrow">
        Methodology &amp; scope
      </h2>
      <div className="methodology__grid">
        <div>
          <h3>What is measured</h3>
          <p>
            Each frame is downsampled to a 48×27 grid in linear light (Rec. 709 luminance). A tile records a
            transition when relative luminance swings by at least <b>10%</b> and the darker state is below <b>0.80</b>{' '}
            (the ITU-R BT.1702-3 / WCAG 2.3.1 general-flash definition). Separately, it records a{' '}
            <b>saturated-red</b> transition when the shift in red chromaticity is large enough.
          </p>
        </div>
        <div>
          <h3>When it is a hazard</h3>
          <p>
            Transitions only count when they are spatially coherent over at least <b>25%</b> of the screen (or a dense
            local region). A sequence fails when more than <b>3 flashes</b> fall in any 1-second window. The{' '}
            <b>Strict</b> preset tightens these limits to 7%, 20% and more than 2 flashes. Episodes lasting 5 s or
            more are flagged as <i>extended</i>.
          </p>
        </div>
        <div>
          <h3>How mitigation works</h3>
          <p>
            Frames are held for a 250–600 ms lookahead, so the guard sees a violation before it reaches the
            screen. Smart Damp limits how fast each pixel's luminance can change, anchored to its value when the
            hazard began. Soft Dim and Blackout reduce gain instead. Audio is delayed by the same amount to keep
            lip sync.
          </p>
        </div>
        <div>
          <h3>Scope &amp; limits</h3>
          <p>
            SafeView is an open-source analysis and mitigation tool. It is <b>not a certified medical device</b>,
            and it does not replace formal compliance testing (e.g. Harding FPA or Ofcom). Results depend on decoding,
            sampling rate, display brightness and viewing distance, none of which are modelled. Everything runs
            locally in your browser.
          </p>
        </div>
      </div>
    </section>
  );
}
