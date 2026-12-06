pub(crate) const LUMA: [f32; 3] = [0.2126, 0.7152, 0.0722];

const fn srgb_lut() -> [f32; 256] {
    let mut table = [0.0; 256];
    let mut index = 0;
    while index < table.len() {
        let s = index as f64 / 255.0;
        table[index] = if s <= 0.04045 {
            (s / 12.92) as f32
        } else {
            let base = (s + 0.055) / 1.055;
            // base^2.4 = base² × (fifth_root(base))².
            let mut root = 1.0;
            let mut step = 0;
            while step < 24 {
                let square = root * root;
                root = (4.0 * root + base / (square * square)) / 5.0;
                step += 1;
            }
            (base * base * root * root) as f32
        };
        index += 1;
    }
    table
}

pub(crate) static SRGB_TO_LINEAR: [f32; 256] = srgb_lut();

pub(crate) fn linear_rgb(pixel: &[u8]) -> [f32; 3] {
    [
        SRGB_TO_LINEAR[pixel[0] as usize],
        SRGB_TO_LINEAR[pixel[1] as usize],
        SRGB_TO_LINEAR[pixel[2] as usize],
    ]
}

pub(crate) fn luminance([r, g, b]: [f32; 3]) -> f32 {
    LUMA[0] * r + LUMA[1] * g + LUMA[2] * b
}

#[derive(Clone, Copy)]
pub(crate) struct Chroma {
    u: f32,
    v: f32,
    saturated: bool,
}

impl Chroma {
    pub(crate) const EMPTY: Self = Self {
        u: 0.0,
        v: 0.0,
        saturated: false,
    };

    pub(crate) fn from_rgb([r, g, b]: [f32; 3]) -> Self {
        let x = 0.4124564 * r + 0.3575761 * g + 0.1804375 * b;
        let y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b;
        let z = 0.0193339 * r + 0.119192 * g + 0.9503041 * b;
        let denominator = x + 15.0 * y + 3.0 * z;
        let (u, v) = if denominator < 1e-6 {
            (0.1978, 0.4683)
        } else {
            (4.0 * x / denominator, 9.0 * y / denominator)
        };
        let sum = r + g + b;
        Self {
            u,
            v,
            saturated: r >= 0.04 && sum > 0.04 && r / sum >= 0.80,
        }
    }

    pub(crate) fn redward(self) -> f32 {
        // Nearness to the red primary sets polarity, independent of luminance.
        -self.distance_squared(0.4507, 0.5229)
    }

    pub(crate) fn transition(self, other: Self, threshold: f32) -> bool {
        (self.saturated || other.saturated) && self.distance_squared(other.u, other.v) >= threshold
    }

    fn distance_squared(self, u: f32, v: f32) -> f32 {
        let du = self.u - u;
        let dv = self.v - v;
        du * du + dv * dv
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn encode_srgb(linear: f32) -> u8 {
    let srgb = if linear <= 0.0031308 {
        linear * 12.92
    } else {
        1.055 * linear.powf(1.0 / 2.4) - 0.055
    };
    (srgb.clamp(0.0, 1.0) * 255.0).round() as u8
}
