use crate::color::Chroma;
use crate::spatial::{has_coherent_sign, pool_regions};
use crate::TILES;

#[derive(Clone, Copy)]
pub(crate) struct Extremes<T> {
    low: T,
    high: T,
    direction: i8,
}

impl<T: Copy> Extremes<T> {
    pub(crate) const fn new(sample: T) -> Self {
        Self {
            low: sample,
            high: sample,
            direction: 0,
        }
    }

    fn step(
        &mut self,
        sample: T,
        rank: impl Fn(T) -> f32,
        transition: impl Fn(T, T) -> bool,
    ) -> i8 {
        let position = rank(sample);
        if self.direction <= 0 && position > rank(self.low) && transition(self.low, sample) {
            *self = Self::new(sample);
            self.direction = 1;
            return 1;
        }
        if self.direction >= 0 && position < rank(self.high) && transition(self.high, sample) {
            *self = Self::new(sample);
            self.direction = -1;
            return -1;
        }
        if self.direction <= 0 && position <= rank(self.low) {
            self.low = sample;
        }
        if self.direction >= 0 && position >= rank(self.high) {
            self.high = sample;
        }
        0
    }
}

impl Extremes<f32> {
    pub(crate) fn luma_edge(&mut self, sample: f32, threshold: f32) -> i8 {
        self.step(
            sample,
            |y| y,
            |a, b| (a - b).abs() >= threshold && a.min(b) < 0.80,
        )
    }
}

impl Extremes<Chroma> {
    pub(crate) fn red_edge(&mut self, sample: Chroma, threshold_squared: f32) -> i8 {
        self.step(sample, Chroma::redward, |a, b| {
            a.transition(b, threshold_squared)
        })
    }
}

pub(crate) const WINDOW_MS: f64 = 1000.0;
// Enough for alternating frame edges through 128 fps, including the 30/60 fps inputs.
const FLASH_CAPACITY: usize = 64;

pub(crate) struct FlashHistory {
    timestamps: [f64; FLASH_CAPACITY],
    next: usize,
    count: usize,
    last_pair_ms: f64,
}

impl FlashHistory {
    const fn new() -> Self {
        Self {
            timestamps: [0.0; FLASH_CAPACITY],
            next: 0,
            count: 0,
            last_pair_ms: 0.0,
        }
    }

    fn expire(&mut self, now: f64) {
        while self.count > 0 {
            let oldest = (self.next + FLASH_CAPACITY - self.count) % FLASH_CAPACITY;
            if now - self.timestamps[oldest] < WINDOW_MS - 1e-6 {
                break;
            }
            self.count -= 1;
        }
    }

    fn push(&mut self, now: f64, pair_duration_ms: f64) {
        self.timestamps[self.next] = now;
        self.next = (self.next + 1) % FLASH_CAPACITY;
        self.count = (self.count + 1).min(FLASH_CAPACITY);
        self.last_pair_ms = pair_duration_ms;
    }

    pub(crate) fn count(&self) -> u32 {
        self.count as u32
    }

    pub(crate) fn risk(&self, now: f64, needed: u32, lookahead_ms: f64) -> f32 {
        if self.count >= needed as usize {
            return 1.0;
        }
        if self.count == 0 {
            return 0.0;
        }
        let last = self.timestamps[(self.next + FLASH_CAPACITY - 1) % FLASH_CAPACITY];
        if self.count == 1 {
            let period = 2.0 * self.last_pair_ms;
            if period <= WINDOW_MS / f64::from(needed - 1) && now - last <= period {
                return 0.20;
            }
            return 0.0;
        }
        let previous = self.timestamps[(self.next + FLASH_CAPACITY - 2) % FLASH_CAPACITY];
        let period = last - previous;
        if period > WINDOW_MS / f64::from(needed - 1) || now - last > period * 1.25 {
            return 0.0;
        }
        let progress = (self.count as f32 - 1.0) / (needed as f32 - 1.0);
        let wait = period * (needed as usize - self.count) as f64;
        let forecast = (lookahead_ms / wait).clamp(0.0, 1.0) as f32;
        (progress * (1.0 + 0.25 * forecast)).min(0.95)
    }
}

pub(crate) struct Channel {
    pending_sign: [i8; TILES],
    pending_time: [f64; TILES],
    pub(crate) history: FlashHistory,
}

impl Channel {
    pub(crate) const fn new() -> Self {
        Self {
            pending_sign: [0; TILES],
            pending_time: [0.0; TILES],
            history: FlashHistory::new(),
        }
    }

    pub(crate) fn step(
        &mut self,
        signs: &mut [i8; TILES],
        now: f64,
        area_percent: usize,
    ) -> (f32, bool) {
        self.history.expire(now);
        let pooled = pool_regions(signs, area_percent);
        let area = (pooled.pos_tiles + pooled.neg_tiles).min(TILES) as f32 / TILES as f32;
        if pooled.pos_tiles == 0 && pooled.neg_tiles == 0 {
            signs.fill(0);
            return (0.0, false);
        }

        let mut overlap_pos = [0i8; TILES];
        let mut overlap_neg = [0i8; TILES];
        let mut overlap_pos_count = 0usize;
        let mut overlap_neg_count = 0usize;
        for index in 0..TILES {
            let current = pooled.coherent[index];
            if current == 0 {
                continue;
            }
            let prior = self.pending_sign[index];
            if prior == -current && now - self.pending_time[index] < WINDOW_MS {
                if current > 0 {
                    overlap_pos[index] = 1;
                    overlap_pos_count += 1;
                } else {
                    overlap_neg[index] = -1;
                    overlap_neg_count += 1;
                }
            }
        }

        let matched_pos = overlap_pos_count > 0 && has_coherent_sign(&overlap_pos, 1, area_percent);
        let matched_neg =
            overlap_neg_count > 0 && has_coherent_sign(&overlap_neg, -1, area_percent);

        if matched_pos || matched_neg {
            let mut matched = [0i8; TILES];
            let mut pair_duration = WINDOW_MS;
            for index in 0..TILES {
                let hit = if matched_pos && overlap_pos[index] != 0 {
                    1
                } else if matched_neg && overlap_neg[index] != 0 {
                    -1
                } else {
                    0
                };
                if hit != 0 {
                    matched[index] = hit;
                    pair_duration = pair_duration.min(now - self.pending_time[index]);
                    self.pending_sign[index] = 0;
                    self.pending_time[index] = 0.0;
                } else if pooled.coherent[index] != 0 {
                    self.pending_sign[index] = pooled.coherent[index];
                    self.pending_time[index] = now;
                }
            }
            self.history.push(now, pair_duration);
            *signs = matched;
            return (area, true);
        }

        for index in 0..TILES {
            if pooled.coherent[index] != 0 {
                self.pending_sign[index] = pooled.coherent[index];
                self.pending_time[index] = now;
            }
        }
        signs.fill(0);
        (area, false)
    }
}
