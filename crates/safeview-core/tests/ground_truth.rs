use safeview_core::benchmark::{run_case, Signal, CASES};
use safeview_core::{
    Analyzer, LookaheadPipeline, Preset, RgbaFrame, EXTENDED, LUMINANCE, SATURATED_RED, TILES,
};

fn frame(rgb: [u8; 3]) -> RgbaFrame {
    let mut frame = [255; TILES * 4];
    for pixel in frame.as_chunks_mut::<4>().0 {
        pixel[..3].copy_from_slice(&rgb);
    }
    frame
}

#[test]
fn hazardous_clips_have_the_expected_flash_counts_and_are_mitigated() {
    for &case in CASES.iter().filter(|case| case.hazard_kind != 0) {
        let result = run_case(case);
        assert_eq!(result.source_kind, case.hazard_kind, "{}", case.name);
        assert_eq!(
            result.source_flashes, case.expected_flashes,
            "{}",
            case.name
        );
        assert_eq!(
            result.peak_lum_flashes,
            if case.hazard_kind == LUMINANCE {
                case.expected_peak
            } else {
                0
            },
            "{}",
            case.name
        );
        assert_eq!(
            result.peak_red_flashes,
            if case.hazard_kind == SATURATED_RED {
                case.expected_peak
            } else {
                0
            },
            "{}",
            case.name
        );
        assert!(result.source_hazard_frames > 0, "{}", case.name);
        assert_eq!(result.filtered_hazard_frames, 0, "{}", case.name);
        assert_eq!(result.emitted_frames, case.frame_count(), "{}", case.name);
        assert!(result.modified_frames > 0, "{}", case.name);
        assert!(result.max_damping > 0.9, "{}", case.name);
    }
}

#[test]
fn clean_clips_are_bit_exact_through_lookahead() {
    for &case in CASES.iter().filter(|case| case.hazard_kind == 0) {
        let result = run_case(case);
        assert_eq!(result.source_kind, 0, "{}", case.name);
        assert_eq!(
            result.source_flashes, case.expected_flashes,
            "{}",
            case.name
        );
        assert_eq!(result.filtered_hazard_frames, 0, "{}", case.name);
        assert_eq!(result.modified_frames, 0, "{}", case.name);
        assert_eq!(result.max_damping, 0.0, "{}", case.name);
        assert_eq!(result.emitted_frames, case.frame_count(), "{}", case.name);
    }
}

#[test]
fn isolated_red_samples_are_calibrated_in_linear_light() {
    let mut analyzer = Analyzer::new(Preset::Standard);
    for signal in [Signal::RedGreen, Signal::RedCyan] {
        analyzer.flush_cut();
        let red = analyzer.analyze_frame(&signal.frame_at(0.0), 0.0).mean_luma;
        let other = analyzer
            .analyze_frame(&signal.frame_at(75.0), 75.0)
            .mean_luma;
        assert!((red - other).abs() < 0.01, "{red} {other}");
    }
}

#[test]
fn clock_errors_and_cuts_leave_session_counts_intact() {
    let mut analyzer = Analyzer::new(Preset::Strict);
    let white = frame([255; 3]);
    let black = frame([0; 3]);
    for i in 0..10 {
        analyzer.analyze_frame(if i % 2 == 0 { &white } else { &black }, i as f64 * 70.0);
    }
    let before = analyzer.metrics();
    assert_eq!(before.hazard_level, 2);
    assert!(analyzer.heatmap().iter().all(|&heat| heat > 0));
    for invalid in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, 500.0, 630.0] {
        assert_eq!(analyzer.analyze_frame(&black, invalid), before);
    }
    analyzer.flush_cut();
    let cut = analyzer.metrics();
    assert_eq!(cut.total_flashes_detected, before.total_flashes_detected);
    assert_eq!(cut.total_hazards_mitigated, before.total_hazards_mitigated);
    assert_eq!(cut.frame_count, before.frame_count);
    assert_eq!(cut.hazard_level, 0);
    assert!(analyzer.heatmap().iter().all(|&heat| heat == 0));
    assert_eq!(analyzer.preset(), Preset::Strict);
    assert_eq!(analyzer.analyze_frame(&black, 0.0).lum_flashes_1s, 0);
    assert_eq!(analyzer.analyze_frame(&white, 70.0).lum_flashes_1s, 0);
}

#[test]
fn lookahead_uses_wall_clock_and_drains_in_order() {
    let mut pipeline = LookaheadPipeline::new(Preset::Standard, 400.0);
    let black = frame([0; 3]);
    assert!(pipeline.push_frame(&black, 0.0).is_none());
    assert!(pipeline.push_frame(&black, f64::NAN).is_none());
    assert!(pipeline.push_frame(&black, 399.9).is_none());
    assert_eq!(
        pipeline.push_frame(&black, 400.0).unwrap().timestamp_ms,
        0.0
    );
    assert_eq!(pipeline.drain_frame().unwrap().timestamp_ms, 399.9);
    assert_eq!(pipeline.drain_frame().unwrap().timestamp_ms, 400.0);
    assert!(pipeline.drain_frame().is_none());
    pipeline.flush_cut();
    assert!(pipeline.push_frame(&black, 0.0).is_none());
}

#[test]
fn localized_heatmap_releases_and_sustained_activity_sets_extended_bit() {
    let mut analyzer = Analyzer::new(Preset::Standard);
    let signal = Signal::Quadrant;
    for i in 0..420 {
        let timestamp = f64::from(i) * 1000.0 / 60.0;
        analyzer.analyze_frame(&signal.frame_at(timestamp), timestamp);
    }
    assert_eq!(analyzer.metrics().hazard_kind, LUMINANCE | EXTENDED);
    assert!(analyzer.heatmap()[0] > 0);
    assert_eq!(analyzer.heatmap()[TILES - 1], 0);
    let dark = frame([0; 3]);
    let mut previous_heat = analyzer.heatmap()[0];
    for i in 1..100 {
        let metrics = analyzer.analyze_frame(&dark, 7000.0 + f64::from(i) * 20.0);
        let heat = analyzer.heatmap()[0];
        assert!(heat <= previous_heat);
        previous_heat = heat;
        if i == 99 {
            assert_eq!(metrics.hazard_level, 0);
            assert_eq!(metrics.damping_strength, 0.0);
            assert_eq!(metrics.dim_factor, 1.0);
            assert_eq!(heat, 0);
        }
    }
}

#[test]
fn strict_changes_thresholds_and_requires_only_three_pairs() {
    // The two gray levels differ by about 0.08 in linear light.
    let low = frame([115; 3]);
    let high = frame([138; 3]);
    let mut standard = Analyzer::new(Preset::Standard);
    let mut strict = Analyzer::new(Preset::Strict);
    for i in 0..=6 {
        let frame = if i % 2 == 0 { &low } else { &high };
        standard.analyze_frame(frame, i as f64 * 120.0);
        strict.analyze_frame(frame, i as f64 * 120.0);
    }
    assert_eq!(standard.metrics().lum_flashes_1s, 0);
    assert_eq!(strict.metrics().lum_flashes_1s, 3);
    assert_eq!(strict.metrics().hazard_level, 2);
}

#[test]
fn isolated_edges_from_different_regions_do_not_form_a_flash() {
    let mut analyzer = Analyzer::new(Preset::Standard);
    let mut left = frame([0; 3]);
    let mut both = left;
    let mut right = left;
    for (index, ((l, b), r)) in left
        .as_chunks_mut::<4>()
        .0
        .iter_mut()
        .zip(both.as_chunks_mut::<4>().0.iter_mut())
        .zip(right.as_chunks_mut::<4>().0.iter_mut())
        .enumerate()
    {
        b[..3].fill(255);
        if index % 48 < 24 {
            l[..3].fill(255);
        } else {
            r[..3].fill(255);
        }
    }
    analyzer.analyze_frame(&left, 0.0);
    analyzer.analyze_frame(&both, 50.0);
    assert_eq!(analyzer.analyze_frame(&right, 100.0).lum_flashes_1s, 0);
}

#[test]
fn a_fast_pair_arms_risk_and_lookahead_damps_before_the_fourth_flash() {
    let mut analyzer = Analyzer::new(Preset::Standard);
    let mut pipeline = LookaheadPipeline::new(Preset::Standard, 400.0);
    analyzer.set_lookahead_ms(400.0);
    let mut first_damped = None;
    let mut first_active = None;
    for i in 0..90 {
        let timestamp = i as f64 * 1000.0 / 60.0;
        let frame = Signal::Square(4.0).frame_at(timestamp);
        let metrics = analyzer.analyze_frame(&frame, timestamp);
        if metrics.hazard_level == 2 {
            first_active.get_or_insert(timestamp);
        }
        if let Some(output) = pipeline.push_frame(&frame, timestamp) {
            if output.damping_strength > 0.0 {
                first_damped.get_or_insert(output.timestamp_ms);
            }
        }
        if i == 15 {
            assert_eq!(metrics.lum_flashes_1s, 1);
            assert_eq!(metrics.hazard_level, 1);
            assert!(metrics.risk_score > 0.0 && metrics.risk_score < 1.0);
        }
    }
    let lead = first_active.unwrap() - first_damped.unwrap();
    assert!((380.0..=401.0).contains(&lead), "{lead} ms");
}

#[test]
fn a_gradual_ucs_ramp_pairs_once_per_cycle() {
    let mut analyzer = Analyzer::new(Preset::Standard);
    for i in 0..180 {
        let phase = (i % 12) as f64 / 12.0;
        let fraction_red = (2.0 * phase - 1.0).abs();
        // Mix in linear light so the two endpoints and the path share luminance.
        let encode = |x: f64| {
            let srgb = if x <= 0.0031308 {
                x * 12.92
            } else {
                1.055 * x.powf(1.0 / 2.4) - 0.055
            };
            (srgb * 255.0).round() as u8
        };
        let sample = frame([
            encode(fraction_red),
            encode((1.0 - fraction_red) * 0.2126 / 0.7152),
            0,
        ]);
        analyzer.analyze_frame(&sample, f64::from(i) * 1000.0 / 60.0);
    }
    let result = analyzer.metrics();
    assert_eq!(result.total_flashes_detected, 15);
    assert_eq!(result.lum_flashes_1s, 0);
    assert_eq!(result.red_flashes_1s, 5);
    assert_eq!(result.hazard_kind, SATURATED_RED);
}

#[test]
fn opposing_phase_halves_match_full_frame_flash_rate_under_both_presets() {
    for preset in [Preset::Standard, Preset::Strict] {
        let mut opposing = Analyzer::new(preset);
        let mut control = Analyzer::new(preset);
        let mut opposing_peak = 0u32;
        let mut control_peak = 0u32;
        for i in 0..180 {
            let timestamp = f64::from(i) * 1000.0 / 60.0;
            let op_m =
                opposing.analyze_frame(&Signal::OpposingHalves(5.0).frame_at(timestamp), timestamp);
            let ct_m = control.analyze_frame(&Signal::Square(5.0).frame_at(timestamp), timestamp);
            opposing_peak = opposing_peak.max(op_m.lum_flashes_1s);
            control_peak = control_peak.max(ct_m.lum_flashes_1s);
        }
        assert_eq!(opposing_peak, 5);
        assert_eq!(opposing_peak, control_peak);
        assert_eq!(opposing.metrics().hazard_level, 2);
        assert_eq!(opposing.metrics().hazard_kind, LUMINANCE);
        assert!(opposing.heatmap()[0] > 0);
        assert!(opposing.heatmap()[TILES - 1] > 0);
    }
}

#[test]
fn multi_band_opposing_phases_and_minority_patch_overlapping_slower_region_are_detected() {
    let make_bands = |phase_high: bool, vertical: bool, band_size: usize| -> RgbaFrame {
        let mut out = [255u8; TILES * 4];
        for (idx, pixel) in out.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let coord = if vertical { idx % 48 } else { idx / 48 };
            let high = phase_high ^ (coord / band_size).is_multiple_of(2);
            let v = if high { 255 } else { 0 };
            pixel[..3].fill(v);
        }
        out
    };

    for (name, vertical, band_size) in [
        ("3 vertical bands (16 cols)", true, 16),
        ("4 vertical bands (12 cols)", true, 12),
        ("3 horizontal bands (9 rows)", false, 9),
    ] {
        for preset in [Preset::Standard, Preset::Strict] {
            let mut analyzer = Analyzer::new(preset);
            let mut peak = 0u32;
            for i in 0..180 {
                let ts = f64::from(i) * 1000.0 / 60.0;
                let high = ((2.0 * 5.0 * (ts / 1000.0) + 1e-9) as u64).is_multiple_of(2);
                let m = analyzer.analyze_frame(&make_bands(high, vertical, band_size), ts);
                peak = peak.max(m.lum_flashes_1s);
            }
            assert_eq!(peak, 5, "{name} ({preset:?})");
            assert_eq!(analyzer.metrics().hazard_level, 2, "{name} ({preset:?})");
        }
    }

    // 14x14 (196-tile) 4 Hz strobe on left overlapping a 31-column 2 Hz strobe on right.
    let mut analyzer = Analyzer::new(Preset::Standard);
    let mut peak = 0u32;
    let mut saw_hazard = false;
    for i in 0..180 {
        let ts = f64::from(i) * 1000.0 / 60.0;
        let t = ts / 1000.0;
        let fast = ((2.0 * 4.0 * t + 1e-9) as u64).is_multiple_of(2);
        let slow = ((2.0 * 2.0 * t + 1e-9) as u64).is_multiple_of(2);
        let mut rgba = [255u8; TILES * 4];
        for (idx, pixel) in rgba.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let x = idx % 48;
            let y = idx / 48;
            let bright = if x < 14 && y < 14 {
                fast
            } else if x >= 48 - 31 {
                slow
            } else {
                false
            };
            pixel[..3].fill(if bright { 255 } else { 0 });
        }
        let m = analyzer.analyze_frame(&rgba, ts);
        peak = peak.max(m.lum_flashes_1s);
        if m.hazard_level == 2 {
            saw_hazard = true;
        }
    }
    assert!(peak >= 4, "minority 4 Hz patch suppressed: peak={peak}");
    assert!(
        saw_hazard,
        "minority 4 Hz patch produced zero hazard frames"
    );

    // 24x6 + 6x3 (162-tile) 4 Hz patch surrounded on all sides by a 2 Hz strobe (both presets).
    for preset in [Preset::Standard, Preset::Strict] {
        let mut enclosed = Analyzer::new(preset);
        let mut enclosed_peak = 0u32;
        let mut enclosed_hazard = false;
        for i in 0..180 {
            let ts = f64::from(i) * 1000.0 / 60.0;
            let t = ts / 1000.0;
            let fast = ((2.0 * 4.0 * t + 1e-9) as u64).is_multiple_of(2);
            let slow = ((2.0 * 2.0 * t + 1e-9) as u64).is_multiple_of(2);
            let mut rgba = [255u8; TILES * 4];
            for (idx, pixel) in rgba.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                let x = idx % 48;
                let y = idx / 48;
                let in_patch = ((6..30).contains(&x) && (4..10).contains(&y))
                    || ((6..12).contains(&x) && (10..13).contains(&y));
                let bright = if in_patch { fast } else { slow };
                pixel[..3].fill(if bright { 255 } else { 0 });
            }
            let m = enclosed.analyze_frame(&rgba, ts);
            enclosed_peak = enclosed_peak.max(m.lum_flashes_1s);
            if m.hazard_level == 2 {
                enclosed_hazard = true;
            }
        }
        assert!(
            enclosed_peak >= 4,
            "surrounded 24x6+6x3 patch suppressed ({preset:?}): peak={enclosed_peak}"
        );
        assert!(
            enclosed_hazard,
            "surrounded 24x6+6x3 patch produced zero hazards ({preset:?})"
        );
    }
}

#[test]
fn bar_and_checker_pans_stay_clean_at_both_30fps_and_60fps() {
    for signal in [
        Signal::HorizontalChecker,
        Signal::VerticalChecker,
        Signal::HorizontalBars,
        Signal::VerticalBars,
    ] {
        for fps in [30usize, 60] {
            for preset in [Preset::Standard, Preset::Strict] {
                let mut analyzer = Analyzer::new(preset);
                let mut hazards = 0usize;
                for i in 0..(3 * fps) {
                    let ts = i as f64 * 1000.0 / fps as f64;
                    let m = analyzer.analyze_frame(&signal.frame_at(ts), ts);
                    if m.hazard_level == 2 {
                        hazards += 1;
                    }
                }
                assert_eq!(hazards, 0, "pan triggered at {fps} fps ({preset:?})");
                assert_eq!(
                    analyzer.metrics().total_flashes_detected,
                    0,
                    "pan flashes at {fps} fps ({preset:?})"
                );
            }
        }
    }
}
