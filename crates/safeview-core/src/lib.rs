#![cfg_attr(target_arch = "wasm32", no_std)]

//! Flash detection on a 48 × 27 grid of 8-bit sRGB pixels. Timestamps are elapsed
//! playback time in milliseconds. Call `flush_cut` before starting a new timebase.

mod color;
mod spatial;
mod transition;

#[cfg(not(target_arch = "wasm32"))]
pub mod benchmark;
#[cfg(not(target_arch = "wasm32"))]
mod mitigation;
#[cfg(target_arch = "wasm32")]
mod wasm_abi;

#[cfg(not(target_arch = "wasm32"))]
pub use mitigation::{LookaheadPipeline, MitigatedFrame, SmartDampFilter};

use color::{linear_rgb, luminance, Chroma};
use transition::{Channel, Extremes, WINDOW_MS};

pub const GRID_W: usize = 48;
pub const GRID_H: usize = 27;
pub const TILES: usize = GRID_W * GRID_H;
pub const INPUT_LEN: usize = TILES * 4;
pub const LUMINANCE: u32 = 1;
pub const SATURATED_RED: u32 = 2;
pub const EXTENDED: u32 = 4;

pub type RgbaFrame = [u8; INPUT_LEN];

const ATTACK_MS: f32 = 65.0;
const RELEASE_MS: f32 = 450.0;
const MAX_LOOKAHEAD_MS: f32 = 5000.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[repr(u32)]
pub enum Preset {
    #[default]
    Standard = 0,
    Strict = 1,
}

impl Preset {
    #[cfg(target_arch = "wasm32")]
    pub(crate) const fn from_abi(value: u32) -> Self {
        match value {
            1 => Self::Strict,
            _ => Self::Standard,
        }
    }

    const fn thresholds(self) -> Thresholds {
        match self {
            Self::Standard => Thresholds {
                luma: 0.10,
                red: 0.20,
                area_percent: 25,
                flashes: 4,
            },
            Self::Strict => Thresholds {
                luma: 0.07,
                red: 0.15,
                area_percent: 20,
                flashes: 3,
            },
        }
    }
}

struct Thresholds {
    luma: f32,
    red: f32,
    area_percent: usize,
    flashes: u32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Metrics {
    pub mean_luma: f32,
    pub max_luma_delta: f32,
    pub lum_flashes_1s: u32,
    pub red_flashes_1s: u32,
    pub coherent_lum_area: f32,
    pub coherent_red_area: f32,
    pub risk_score: f32,
    pub hazard_level: u32,
    pub hazard_kind: u32,
    pub damping_strength: f32,
    pub red_desat_strength: f32,
    pub dim_factor: f32,
    pub max_luma_slew: f32,
    /// Counts a frame with a new flash once when both channels pair on that frame.
    pub total_flashes_detected: u64,
    /// Counts active episodes for which mitigation was requested.
    pub total_hazards_mitigated: u64,
    pub frame_count: u64,
}

impl Metrics {
    const SAFE: Self = Self {
        mean_luma: 0.0,
        max_luma_delta: 0.0,
        lum_flashes_1s: 0,
        red_flashes_1s: 0,
        coherent_lum_area: 0.0,
        coherent_red_area: 0.0,
        risk_score: 0.0,
        hazard_level: 0,
        hazard_kind: 0,
        damping_strength: 0.0,
        red_desat_strength: 0.0,
        dim_factor: 1.0,
        max_luma_slew: 1.0,
        total_flashes_detected: 0,
        total_hazards_mitigated: 0,
        frame_count: 0,
    };

    pub const fn to_abi_array(self) -> [f32; 16] {
        [
            self.mean_luma,
            self.max_luma_delta,
            self.lum_flashes_1s as f32,
            self.red_flashes_1s as f32,
            self.coherent_lum_area,
            self.coherent_red_area,
            self.risk_score,
            self.hazard_level as f32,
            self.hazard_kind as f32,
            self.damping_strength,
            self.red_desat_strength,
            self.dim_factor,
            self.max_luma_slew,
            self.total_flashes_detected as f32,
            self.total_hazards_mitigated as f32,
            self.frame_count as f32,
        ]
    }
}

#[derive(Clone, Copy)]
struct Tile {
    luma: Extremes<f32>,
    red: Extremes<Chroma>,
    previous_luma: f32,
}

impl Tile {
    const fn new(y: f32, chroma: Chroma) -> Self {
        Self {
            luma: Extremes::new(y),
            red: Extremes::new(chroma),
            previous_luma: y,
        }
    }
}

pub struct Analyzer {
    preset: Preset,
    lookahead_ms: f64,
    timestamp_ms: Option<f64>,
    active_since_ms: Option<f64>,
    metrics: Metrics,
    tiles: [Tile; TILES],
    luma: Channel,
    red: Channel,
    heat: [f32; TILES],
    heatmap: [u8; TILES],
}

impl Analyzer {
    pub const fn new(preset: Preset) -> Self {
        Self {
            preset,
            lookahead_ms: 0.0,
            timestamp_ms: None,
            active_since_ms: None,
            metrics: Metrics::SAFE,
            tiles: [Tile::new(0.0, Chroma::EMPTY); TILES],
            luma: Channel::new(),
            red: Channel::new(),
            heat: [0.0; TILES],
            heatmap: [0; TILES],
        }
    }

    pub const fn preset(&self) -> Preset {
        self.preset
    }

    pub const fn metrics(&self) -> Metrics {
        self.metrics
    }

    pub const fn heatmap(&self) -> &[u8; TILES] {
        &self.heatmap
    }

    pub fn set_preset(&mut self, preset: Preset) {
        if self.preset != preset {
            self.preset = preset;
            self.flush_cut();
        }
    }

    /// Sets the horizon for risk projection. The native lookahead pipeline additionally
    /// queues actual frames and plans mitigation from confirmed future hazards.
    pub fn set_lookahead_ms(&mut self, ms: f32) {
        if ms.is_finite() {
            self.lookahead_ms = f64::from(ms.clamp(0.0, MAX_LOOKAHEAD_MS));
        }
    }

    pub fn flush_cut(&mut self) {
        self.timestamp_ms = None;
        self.active_since_ms = None;
        self.luma = Channel::new();
        self.red = Channel::new();
        self.heat.fill(0.0);
        self.heatmap.fill(0);
        self.metrics = Metrics {
            total_flashes_detected: self.metrics.total_flashes_detected,
            total_hazards_mitigated: self.metrics.total_hazards_mitigated,
            frame_count: self.metrics.frame_count,
            ..Metrics::SAFE
        };
    }

    /// Invalid and non-increasing timestamps leave state unchanged. A gap of at
    /// least a second starts a new baseline because no samples bridge the gap.
    pub fn analyze_frame(&mut self, rgba: &RgbaFrame, timestamp_ms: f64) -> Metrics {
        if !self.accepts_timestamp(timestamp_ms) {
            return self.metrics;
        }
        if self
            .timestamp_ms
            .is_some_and(|last| timestamp_ms - last >= WINDOW_MS)
        {
            self.flush_cut();
        }
        let previous = self.timestamp_ms.replace(timestamp_ms);
        let dt = previous.map_or(0.0, |last| (timestamp_ms - last) as f32);
        let thresholds = self.preset.thresholds();
        let red_threshold_squared = thresholds.red * thresholds.red;
        let mut luma_signs = [0; TILES];
        let mut red_signs = [0; TILES];
        let mut luma_sum = 0.0f64;
        let mut max_delta = 0.0f32;

        // Neighboring tiles often have identical color. Reuse the last conversion within
        // this frame while updating each tile's independent temporal state.
        let mut last_rgb = [0; 3];
        let mut y = 0.0;
        let mut chroma = Chroma::from_rgb([0.0; 3]);
        for (index, pixel) in rgba.as_chunks::<4>().0.iter().enumerate() {
            let rgb = [pixel[0], pixel[1], pixel[2]];
            if rgb != last_rgb {
                last_rgb = rgb;
                let linear = linear_rgb(pixel);
                y = luminance(linear);
                chroma = Chroma::from_rgb(linear);
            }
            luma_sum += f64::from(y);
            let tile = &mut self.tiles[index];
            if previous.is_some() {
                max_delta = max_delta.max((y - tile.previous_luma).abs());
                tile.previous_luma = y;
                luma_signs[index] = tile.luma.luma_edge(y, thresholds.luma);
                red_signs[index] = tile.red.red_edge(chroma, red_threshold_squared);
            } else {
                *tile = Tile::new(y, chroma);
            }
        }
        self.metrics.mean_luma = (luma_sum / TILES as f64) as f32;
        self.metrics.max_luma_delta = max_delta;
        self.metrics.frame_count += 1;

        let (luma_area, luma_flash) =
            self.luma
                .step(&mut luma_signs, timestamp_ms, thresholds.area_percent);
        let (red_area, red_flash) =
            self.red
                .step(&mut red_signs, timestamp_ms, thresholds.area_percent);
        self.metrics.coherent_lum_area = luma_area;
        self.metrics.coherent_red_area = red_area;
        self.metrics.lum_flashes_1s = self.luma.history.count();
        self.metrics.red_flashes_1s = self.red.history.count();
        self.metrics.total_flashes_detected += u64::from(luma_flash || red_flash);
        for index in 0..TILES {
            self.heat[index] = if luma_signs[index] != 0 || red_signs[index] != 0 {
                255.0
            } else {
                (self.heat[index] - 255.0 * dt / RELEASE_MS).max(0.0)
            };
            self.heatmap[index] = self.heat[index] as u8;
        }

        let luma_risk = self
            .luma
            .history
            .risk(timestamp_ms, thresholds.flashes, self.lookahead_ms);
        let red_risk = self
            .red
            .history
            .risk(timestamp_ms, thresholds.flashes, self.lookahead_ms);
        self.update_envelope(timestamp_ms, dt, luma_risk, red_risk);
        self.metrics
    }

    pub(crate) fn accepts_timestamp(&self, timestamp_ms: f64) -> bool {
        timestamp_ms.is_finite() && self.timestamp_ms.is_none_or(|last| timestamp_ms > last)
    }

    fn update_envelope(&mut self, now: f64, dt: f32, luma_risk: f32, red_risk: f32) {
        let metrics = &mut self.metrics;
        let target = luma_risk.max(red_risk);
        metrics.risk_score = if target == 1.0 {
            1.0
        } else {
            approach(metrics.risk_score, target, dt)
        };
        metrics.damping_strength = approach(metrics.damping_strength, target, dt);
        metrics.red_desat_strength = approach(metrics.red_desat_strength, red_risk, dt);
        metrics.dim_factor = 1.0 - metrics.damping_strength;
        metrics.max_luma_slew = max_luma_slew(metrics.damping_strength);

        if target == 1.0 {
            metrics.hazard_level = 2;
            metrics.hazard_kind = kind(luma_risk == 1.0, red_risk == 1.0);
            if self.active_since_ms.is_none() {
                metrics.total_hazards_mitigated += 1;
            }
            if now - *self.active_since_ms.get_or_insert(now) >= 5000.0 {
                metrics.hazard_kind |= EXTENDED;
            }
        } else {
            self.active_since_ms = None;
            if target > 0.0 || metrics.risk_score > 0.0 || metrics.damping_strength > 0.0 {
                metrics.hazard_level = 1;
                if target > 0.0 {
                    metrics.hazard_kind = kind(luma_risk > 0.0, red_risk > 0.0);
                } else {
                    metrics.hazard_kind &= !EXTENDED;
                }
            } else {
                metrics.hazard_level = 0;
                metrics.hazard_kind = 0;
            }
        }
    }
}

fn kind(luma: bool, red: bool) -> u32 {
    (u32::from(luma) * LUMINANCE) | (u32::from(red) * SATURATED_RED)
}

pub(crate) fn approach(current: f32, target: f32, dt: f32) -> f32 {
    if target >= current {
        (current + dt / ATTACK_MS).min(target)
    } else {
        (current - dt / RELEASE_MS).max(target)
    }
}

pub(crate) fn max_luma_slew(strength: f32) -> f32 {
    1.0 + (0.03 - 1.0) * strength
}
