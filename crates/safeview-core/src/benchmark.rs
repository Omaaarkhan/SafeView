//! Shared deterministic fixtures for the integration tests and native CLI self-test.

use crate::{
    Analyzer, LookaheadPipeline, MitigatedFrame, Preset, RgbaFrame, GRID_W, LUMINANCE,
    SATURATED_RED, TILES,
};

#[derive(Clone, Copy)]
pub enum Signal {
    Square(f64),
    Sine(f64),
    Triangle(f64),
    RedGreen,
    RedCyan,
    Quadrant,
    Sparkle,
    LocalWindow,
    OpposingHalves(f64),
    HorizontalChecker,
    VerticalChecker,
    HorizontalBars,
    VerticalBars,
    BrightShimmer,
    HardCut,
    SlowFade,
}

impl Signal {
    pub fn frame_at(self, time_ms: f64) -> RgbaFrame {
        let t = time_ms / 1000.0;
        let high = |hz| ((2.0 * hz * t + 1e-9) as u64).is_multiple_of(2);
        let gray = |high: bool| [if high { 255 } else { 0 }; 3];
        let mut frame = [255; TILES * 4];
        let color = match self {
            Self::Square(hz) => gray(high(hz)),
            Self::Sine(hz) => linear_gray(0.5 - 0.5 * (std::f64::consts::TAU * hz * t).cos()),
            Self::Triangle(hz) => linear_gray(1.0 - (2.0 * (t * hz).fract() - 1.0).abs()),
            Self::RedGreen => {
                if high(8.0) {
                    [255, 0, 0]
                } else {
                    [0, 148, 0]
                }
            }
            Self::RedCyan => {
                if high(8.0) {
                    [255, 0, 0]
                } else {
                    [0, 142, 142]
                }
            }
            Self::BrightShimmer => linear_gray(if high(10.0) { 0.82 } else { 0.96 }),
            Self::HardCut => gray(time_ms >= 1250.0),
            Self::SlowFade => linear_gray((t / 3.0).clamp(0.0, 1.0)),
            _ => [0; 3],
        };
        let motion = (time_ms * 0.12 + 1e-9) as usize;
        for (index, pixel) in frame.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let x = index % GRID_W;
            let y = index / GRID_W;
            let rgb = match self {
                Self::Quadrant => gray(high(8.0) && x < 26 && y < 15), // 390 tiles, 30.1%
                Self::Sparkle => gray(high(10.0) && x < 13 && y < 8),  // 104 tiles, 8.0%
                Self::LocalWindow => gray(high(8.0) && x < 16 && y < 12), // 192 tiles, 14.8%
                Self::OpposingHalves(hz) => gray(high(hz) ^ (x >= GRID_W / 2)),
                Self::HorizontalChecker => gray(((x + motion) / 4 + y / 4).is_multiple_of(2)),
                Self::VerticalChecker => gray((x / 4 + (y + motion) / 4).is_multiple_of(2)),
                Self::HorizontalBars => gray(((x + motion) / 4).is_multiple_of(2)),
                Self::VerticalBars => gray(((y + motion) / 4).is_multiple_of(2)),
                _ => color,
            };
            pixel[..3].copy_from_slice(&rgb);
        }
        frame
    }
}

fn linear_gray(value: f64) -> [u8; 3] {
    let srgb = if value <= 0.0031308 {
        value * 12.92
    } else {
        1.055 * value.powf(1.0 / 2.4) - 0.055
    };
    [(srgb * 255.0).round() as u8; 3]
}

#[derive(Clone, Copy)]
pub struct Case {
    pub name: &'static str,
    pub signal: Signal,
    pub fps: usize,
    pub playback_speed: f64,
    pub hazard_kind: u32,
    pub expected_flashes: u64,
    pub expected_peak: u32,
}

impl Case {
    pub const fn frame_count(self) -> usize {
        3 * self.fps
    }

    fn source_time(self, frame: usize) -> f64 {
        frame as f64 * 1000.0 / self.fps as f64
    }
}

const fn case(
    name: &'static str,
    signal: Signal,
    fps: usize,
    hazard_kind: u32,
    expected_flashes: u64,
    expected_peak: u32,
) -> Case {
    Case {
        name,
        signal,
        fps,
        playback_speed: 1.0,
        hazard_kind,
        expected_flashes,
        expected_peak,
    }
}

pub const CASES: &[Case] = &[
    case(
        "Square 4 Hz / 30 fps",
        Signal::Square(4.0),
        30,
        LUMINANCE,
        11,
        4,
    ),
    case(
        "Square 4 Hz / 60 fps",
        Signal::Square(4.0),
        60,
        LUMINANCE,
        11,
        4,
    ),
    case(
        "Square 8 Hz / 30 fps",
        Signal::Square(8.0),
        30,
        LUMINANCE,
        23,
        8,
    ),
    case(
        "Square 8 Hz / 60 fps",
        Signal::Square(8.0),
        60,
        LUMINANCE,
        23,
        8,
    ),
    case(
        "Square 15 Hz / 30 fps",
        Signal::Square(15.0),
        30,
        LUMINANCE,
        44,
        15,
    ),
    case(
        "Square 15 Hz / 60 fps",
        Signal::Square(15.0),
        60,
        LUMINANCE,
        44,
        15,
    ),
    case(
        "Square 25 Hz / 30 fps (alias)",
        Signal::Square(25.0),
        30,
        LUMINANCE,
        15,
        5,
    ),
    case(
        "Square 25 Hz / 60 fps",
        Signal::Square(25.0),
        60,
        LUMINANCE,
        74,
        25,
    ),
    case("Sine 5 Hz", Signal::Sine(5.0), 60, LUMINANCE, 15, 5),
    case("Sine 10 Hz", Signal::Sine(10.0), 60, LUMINANCE, 30, 10),
    case("Triangle 5 Hz", Signal::Triangle(5.0), 60, LUMINANCE, 15, 5),
    case(
        "Triangle 10 Hz",
        Signal::Triangle(10.0),
        60,
        LUMINANCE,
        30,
        10,
    ),
    case(
        "Isoluminant red / green",
        Signal::RedGreen,
        60,
        SATURATED_RED,
        23,
        8,
    ),
    case(
        "Isoluminant red / cyan",
        Signal::RedCyan,
        60,
        SATURATED_RED,
        23,
        8,
    ),
    case(
        "Localized 30% strobe",
        Signal::Quadrant,
        60,
        LUMINANCE,
        23,
        8,
    ),
    case(
        "Local-window 15% strobe",
        Signal::LocalWindow,
        60,
        LUMINANCE,
        23,
        8,
    ),
    case(
        "Opposing halves 5 Hz",
        Signal::OpposingHalves(5.0),
        60,
        LUMINANCE,
        14,
        5,
    ),
    Case {
        playback_speed: 2.0,
        ..case(
            "2.2 Hz played at 2x",
            Signal::Square(2.2),
            60,
            LUMINANCE,
            6,
            5,
        )
    },
    case(
        "Horizontal checkerboard pan",
        Signal::HorizontalChecker,
        60,
        0,
        0,
        0,
    ),
    case(
        "Vertical checkerboard pan",
        Signal::VerticalChecker,
        60,
        0,
        0,
        0,
    ),
    case("Horizontal bars pan", Signal::HorizontalBars, 60, 0, 0, 0),
    case("Vertical bars pan", Signal::VerticalBars, 60, 0, 0, 0),
    case("Slow pulse 1.5 Hz", Signal::Square(1.5), 60, 0, 4, 2),
    case("Slow pulse 2.5 Hz", Signal::Square(2.5), 60, 0, 7, 3),
    case(
        "Bright-to-bright shimmer",
        Signal::BrightShimmer,
        60,
        0,
        0,
        0,
    ),
    case("Single hard cut", Signal::HardCut, 60, 0, 0, 0),
    case("Localized 8% sparkle", Signal::Sparkle, 60, 0, 0, 0),
    case("Slow fade", Signal::SlowFade, 60, 0, 0, 0),
];

#[derive(Default)]
pub struct CaseResult {
    pub source_kind: u32,
    pub source_flashes: u64,
    pub peak_lum_flashes: u32,
    pub peak_red_flashes: u32,
    pub source_hazard_frames: usize,
    pub filtered_hazard_frames: usize,
    pub emitted_frames: usize,
    pub modified_frames: usize,
    pub max_damping: f32,
}

impl CaseResult {
    pub fn passed(&self, case: Case) -> bool {
        let peak = self.peak_lum_flashes.max(self.peak_red_flashes);
        self.source_kind == case.hazard_kind
            && self.source_flashes == case.expected_flashes
            && peak == case.expected_peak
            && self.filtered_hazard_frames == 0
            && self.emitted_frames == case.frame_count()
            && if case.hazard_kind == 0 {
                self.modified_frames == 0 && self.max_damping == 0.0
            } else {
                self.source_hazard_frames > 0 && self.modified_frames > 0 && self.max_damping > 0.9
            }
    }
}

pub fn run_case(case: Case) -> CaseResult {
    let mut result = CaseResult::default();
    let mut pipeline = LookaheadPipeline::new(Preset::Standard, 400.0);
    let mut filtered = Analyzer::new(Preset::Standard);
    let mut inspect = |output: MitigatedFrame, result: &mut CaseResult| {
        // Use the frame index to reconstruct exactly the original timestamp, even
        // when converting back from scaled wall-clock timestamps would round it.
        let original = case
            .signal
            .frame_at(case.source_time(result.emitted_frames));
        result.emitted_frames += 1;
        result.modified_frames += usize::from(output.rgba != original);
        result.max_damping = result.max_damping.max(output.damping_strength);
        let metrics = filtered.analyze_frame(&output.rgba, output.timestamp_ms);
        result.filtered_hazard_frames += usize::from(metrics.hazard_level == 2);
    };

    for index in 0..case.frame_count() {
        let source_ms = case.source_time(index);
        let frame = case.signal.frame_at(source_ms);
        if let Some(output) = pipeline.push_frame(&frame, source_ms / case.playback_speed) {
            inspect(output, &mut result);
        }
        while let Some(output) = pipeline.pop_ready_frame() {
            inspect(output, &mut result);
        }
        let source = pipeline.source_metrics();
        result.source_flashes = source.total_flashes_detected;
        result.peak_lum_flashes = result.peak_lum_flashes.max(source.lum_flashes_1s);
        result.peak_red_flashes = result.peak_red_flashes.max(source.red_flashes_1s);
        if source.hazard_level == 2 {
            result.source_hazard_frames += 1;
            result.source_kind |= source.hazard_kind;
        }
    }
    while let Some(output) = pipeline.drain_frame() {
        inspect(output, &mut result);
    }
    result
}
