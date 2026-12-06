use std::collections::VecDeque;

use crate::color::{encode_srgb, linear_rgb, luminance};
use crate::{
    approach, max_luma_slew, Analyzer, Metrics, Preset, RgbaFrame, INPUT_LEN, SATURATED_RED, TILES,
};

const MAX_ANCHORED_EXCURSION: f32 = 0.024;

/// Reference for the shader's linear-light damping. The previous displayed tile and
/// its luminance at attack onset are the two temporal inputs. The anchor prevents
/// consecutive capped steps from accumulating into a hazardous excursion.
pub struct SmartDampFilter {
    previous: Option<RgbaFrame>,
    anchor_luma: [f32; TILES],
    was_damping: bool,
}

impl Default for SmartDampFilter {
    fn default() -> Self {
        Self::new()
    }
}

impl SmartDampFilter {
    pub const fn new() -> Self {
        Self {
            previous: None,
            anchor_luma: [0.0; TILES],
            was_damping: false,
        }
    }

    pub fn flush_cut(&mut self) {
        self.previous = None;
        self.was_damping = false;
    }

    pub fn filter_frame(
        &mut self,
        input: &RgbaFrame,
        output: &mut RgbaFrame,
        damping_strength: f32,
        red_desat_strength: f32,
    ) {
        let strength = unit(damping_strength);
        let desaturation = unit(red_desat_strength);
        if strength == 0.0 && desaturation == 0.0 {
            *output = *input;
            self.previous = Some(*input);
            self.was_damping = false;
            return;
        }

        let previous = self.previous.as_ref().unwrap_or(input);
        let slew = max_luma_slew(strength);
        let excursion = 1.0 + (MAX_ANCHORED_EXCURSION - 1.0) * strength;
        for (index, (pixel, dst)) in input
            .as_chunks::<4>()
            .0
            .iter()
            .zip(output.as_chunks_mut::<4>().0.iter_mut())
            .enumerate()
        {
            let previous_luma = luminance(linear_rgb(&previous[index * 4..][..4]));
            if !self.was_damping {
                self.anchor_luma[index] = previous_luma;
            }

            let mut rgb = linear_rgb(pixel);
            let y = luminance(rgb);
            for channel in &mut rgb {
                *channel += (y - *channel) * desaturation;
            }

            let anchor = self.anchor_luma[index];
            let target = y
                .clamp(anchor - excursion, anchor + excursion)
                .clamp(previous_luma - slew, previous_luma + slew);
            for (channel, dst) in rgb.into_iter().zip(&mut dst[..3]) {
                // Mixing toward black or white reaches the target without clipping
                // a channel independently and changing the requested luminance.
                let linear = if target < y {
                    channel * (target / y)
                } else if y < 1.0 {
                    channel + (1.0 - channel) * ((target - y) / (1.0 - y))
                } else {
                    channel
                };
                *dst = encode_srgb(linear);
            }
            dst[3] = pixel[3];
        }
        self.previous = Some(*output);
        self.was_damping = true;
    }
}

fn unit(value: f32) -> f32 {
    if value.is_finite() {
        value.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

struct BufferedFrame {
    rgba: RgbaFrame,
    timestamp_ms: f64,
    hazard_kind: u32,
}

pub struct MitigatedFrame {
    pub rgba: RgbaFrame,
    pub timestamp_ms: f64,
    pub damping_strength: f32,
    pub red_desat_strength: f32,
}

/// A wall-clock delay queue. Mitigation is gated on a confirmed input violation
/// within the frame's future window, preserving exact bytes for clean streams.
pub struct LookaheadPipeline {
    analyzer: Analyzer,
    filter: SmartDampFilter,
    frames: VecDeque<BufferedFrame>,
    lookahead_ms: f64,
    newest_ms: Option<f64>,
    displayed_ms: Option<f64>,
    damping_strength: f32,
    red_desat_strength: f32,
}

impl LookaheadPipeline {
    pub fn new(preset: Preset, lookahead_ms: f32) -> Self {
        let mut analyzer = Analyzer::new(preset);
        analyzer.set_lookahead_ms(lookahead_ms);
        let lookahead_ms = analyzer.lookahead_ms;
        Self {
            analyzer,
            filter: SmartDampFilter::new(),
            frames: VecDeque::new(),
            lookahead_ms,
            newest_ms: None,
            displayed_ms: None,
            damping_strength: 0.0,
            red_desat_strength: 0.0,
        }
    }

    pub fn source_metrics(&self) -> Metrics {
        self.analyzer.metrics()
    }

    /// Returns the oldest ready output, if any. Use `pop_ready_frame` to catch
    /// up when a time step makes multiple buffered frames ready at once.
    pub fn push_frame(&mut self, rgba: &RgbaFrame, timestamp_ms: f64) -> Option<MitigatedFrame> {
        if !self.analyzer.accepts_timestamp(timestamp_ms) {
            return None;
        }
        let metrics = self.analyzer.analyze_frame(rgba, timestamp_ms);
        self.newest_ms = Some(timestamp_ms);
        self.frames.push_back(BufferedFrame {
            rgba: *rgba,
            timestamp_ms,
            hazard_kind: if metrics.hazard_level == 2 {
                metrics.hazard_kind
            } else {
                0
            },
        });
        self.pop_ready_frame()
    }

    pub fn pop_ready_frame(&mut self) -> Option<MitigatedFrame> {
        let front = self.frames.front()?.timestamp_ms;
        let newest = self.newest_ms?;
        if newest - front + 1e-6 < self.lookahead_ms {
            return None;
        }
        self.drain_frame()
    }

    /// Call after the last input frame to emit the remaining buffered tail.
    pub fn drain_frame(&mut self) -> Option<MitigatedFrame> {
        let frame = self.frames.pop_front()?;
        let future_kind = self
            .frames
            .iter()
            .take_while(|other| other.timestamp_ms - frame.timestamp_ms <= self.lookahead_ms + 1e-6)
            .fold(frame.hazard_kind, |kind, other| kind | other.hazard_kind);
        let previous = self.displayed_ms.replace(frame.timestamp_ms);
        let delta_ms = previous.map_or(crate::ATTACK_MS, |time| (frame.timestamp_ms - time) as f32);
        // Red mitigation must build up on the same timebase as luminance damping.
        self.damping_strength =
            approach(self.damping_strength, f32::from(future_kind != 0), delta_ms);
        self.red_desat_strength = approach(
            self.red_desat_strength,
            f32::from(future_kind & SATURATED_RED != 0),
            delta_ms,
        );

        let mut rgba = [0; INPUT_LEN];
        self.filter.filter_frame(
            &frame.rgba,
            &mut rgba,
            self.damping_strength,
            self.red_desat_strength,
        );
        Some(MitigatedFrame {
            rgba,
            timestamp_ms: frame.timestamp_ms,
            damping_strength: self.damping_strength,
            red_desat_strength: self.red_desat_strength,
        })
    }

    /// Discards queued frames from the old timeline and preserves session counters.
    pub fn flush_cut(&mut self) {
        self.analyzer.flush_cut();
        self.filter.flush_cut();
        self.frames.clear();
        self.newest_ms = None;
        self.displayed_ms = None;
        self.damping_strength = 0.0;
        self.red_desat_strength = 0.0;
    }
}
