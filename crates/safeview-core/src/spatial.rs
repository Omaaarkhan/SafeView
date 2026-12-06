use crate::{GRID_H, GRID_W, TILES};

// A 5×5 pure-polarity block (>=21 of 25 same-sign tiles, 0 opposite-sign tiles)
// preserves compact regions >=5 tiles thick (including a surrounded 24×6 + 6×3 L-patch
// and 3–4 alternating bands) while rejecting 2–4 tile wide camera-pan edges, 4×4
// checkerboards, and 4-tile bar pans at both 30 fps and 60 fps.
const BLOCK_W: usize = 5;
const BLOCK_H: usize = 5;
const BLOCK_MIN: usize = 21;
const WINDOW_W: usize = 24;
const WINDOW_H: usize = 14;
const STRIDE: usize = GRID_W + 1;
const SUM_SIZE: usize = STRIDE * (GRID_H + 1);
const COHERENCE_PERCENT: usize = 60;

pub(crate) struct Pooled {
    pub(crate) pos_tiles: usize,
    pub(crate) neg_tiles: usize,
    pub(crate) coherent: [i8; TILES],
}

fn is_coherent(dominant: usize, opposite: usize, minimum: usize) -> bool {
    dominant >= minimum
        && dominant > opposite
        && (dominant - opposite) * 100 >= (dominant + opposite) * COHERENCE_PERCENT
}

fn mark_pure_blocks(
    positive_sum: &[u16; SUM_SIZE],
    negative_sum: &[u16; SUM_SIZE],
    (block_w, block_h): (usize, usize),
    pos_diff: &mut [i16; SUM_SIZE],
    neg_diff: &mut [i16; SUM_SIZE],
) -> (bool, bool) {
    let mut any_pos = false;
    let mut any_neg = false;
    for y in 0..=GRID_H - block_h {
        for x in 0..=GRID_W - block_w {
            let top_left = y * STRIDE + x;
            let bottom_left = top_left + STRIDE * block_h;
            let win_pos = usize::from(
                positive_sum[bottom_left + block_w] + positive_sum[top_left]
                    - positive_sum[top_left + block_w]
                    - positive_sum[bottom_left],
            );
            let win_neg = usize::from(
                negative_sum[bottom_left + block_w] + negative_sum[top_left]
                    - negative_sum[top_left + block_w]
                    - negative_sum[bottom_left],
            );
            if win_pos >= BLOCK_MIN && win_neg == 0 {
                any_pos = true;
                pos_diff[top_left] += 1;
                pos_diff[top_left + block_w] -= 1;
                pos_diff[bottom_left] -= 1;
                pos_diff[bottom_left + block_w] += 1;
            } else if win_neg >= BLOCK_MIN && win_pos == 0 {
                any_neg = true;
                neg_diff[top_left] += 1;
                neg_diff[top_left + block_w] -= 1;
                neg_diff[bottom_left] -= 1;
                neg_diff[bottom_left + block_w] += 1;
            }
        }
    }
    (any_pos, any_neg)
}

fn qualify_polarity(
    stage1: &[u8; TILES],
    count: usize,
    sign: i8,
    screen_minimum: usize,
    local_minimum: usize,
    out: &mut [i8; TILES],
) -> usize {
    if count >= screen_minimum {
        for (dst, &flag) in out.iter_mut().zip(stage1.iter()) {
            if flag != 0 {
                *dst = sign;
            }
        }
        return count;
    }
    if count < local_minimum {
        return 0;
    }

    let mut sum = [0u16; SUM_SIZE];
    for (y, row) in stage1.as_chunks::<GRID_W>().0.iter().enumerate() {
        let mut row_count = 0u16;
        for (x, &flag) in row.iter().enumerate() {
            row_count += u16::from(flag);
            let above = y * STRIDE + x + 1;
            sum[above + STRIDE] = sum[above] + row_count;
        }
    }

    let mut diff = [0i16; SUM_SIZE];
    let mut any = false;
    for y in 0..=GRID_H - WINDOW_H {
        for x in 0..=GRID_W - WINDOW_W {
            let top_left = y * STRIDE + x;
            let bottom_left = top_left + STRIDE * WINDOW_H;
            let win = usize::from(
                sum[bottom_left + WINDOW_W] + sum[top_left]
                    - sum[top_left + WINDOW_W]
                    - sum[bottom_left],
            );
            if win >= local_minimum {
                any = true;
                diff[top_left] += 1;
                diff[top_left + WINDOW_W] -= 1;
                diff[bottom_left] -= 1;
                diff[bottom_left + WINDOW_W] += 1;
            }
        }
    }
    if !any {
        return 0;
    }

    let mut kept = 0usize;
    let mut col = [0i16; GRID_W];
    for y in 0..GRID_H {
        let mut acc = 0i16;
        let row_diff = y * STRIDE;
        let row_tile = y * GRID_W;
        for x in 0..GRID_W {
            acc += diff[row_diff + x];
            col[x] += acc;
            let idx = row_tile + x;
            if stage1[idx] != 0 && col[x] > 0 {
                out[idx] = sign;
                kept += 1;
            }
        }
    }
    kept
}

pub(crate) fn pool_regions(signs: &[i8; TILES], area_percent: usize) -> Pooled {
    let mut positive = 0;
    let mut negative = 0;
    for &sign in signs {
        positive += usize::from(sign > 0);
        negative += usize::from(sign < 0);
    }

    let screen_minimum = (TILES * area_percent).div_ceil(100);
    // The screen-relative floor also applies to the local test so a compact 8% sparkle
    // cannot pass by occupying a quarter of the smaller window.
    let local_minimum = screen_minimum
        .div_ceil(2)
        .max((WINDOW_W * WINDOW_H * area_percent).div_ceil(100));

    // Only short-circuit when the opposite polarity cannot qualify locally either, so a
    // large region never suppresses a smaller opposite-phase flashing patch.
    if negative < local_minimum && is_coherent(positive, negative, screen_minimum) {
        let mut coherent = [0; TILES];
        for (dst, &sign) in coherent.iter_mut().zip(signs.iter()) {
            if sign > 0 {
                *dst = 1;
            }
        }
        return Pooled {
            pos_tiles: positive,
            neg_tiles: 0,
            coherent,
        };
    }
    if positive < local_minimum && is_coherent(negative, positive, screen_minimum) {
        let mut coherent = [0; TILES];
        for (dst, &sign) in coherent.iter_mut().zip(signs.iter()) {
            if sign < 0 {
                *dst = -1;
            }
        }
        return Pooled {
            pos_tiles: 0,
            neg_tiles: negative,
            coherent,
        };
    }

    if positive.max(negative) < local_minimum {
        return Pooled {
            pos_tiles: 0,
            neg_tiles: 0,
            coherent: [0; TILES],
        };
    }

    // Stage 1: mark tiles belonging to pure 5×5 same-polarity blocks.
    let mut positive_sum = [0u16; SUM_SIZE];
    let mut negative_sum = [0u16; SUM_SIZE];
    for (y, row) in signs.as_chunks::<GRID_W>().0.iter().enumerate() {
        let mut row_positive = 0;
        let mut row_negative = 0;
        for (x, &sign) in row.iter().enumerate() {
            row_positive += u16::from(sign > 0);
            row_negative += u16::from(sign < 0);
            let above = y * STRIDE + x + 1;
            positive_sum[above + STRIDE] = positive_sum[above] + row_positive;
            negative_sum[above + STRIDE] = negative_sum[above] + row_negative;
        }
    }

    let mut pos_diff = [0i16; SUM_SIZE];
    let mut neg_diff = [0i16; SUM_SIZE];
    let (any_pos, any_neg) = mark_pure_blocks(
        &positive_sum,
        &negative_sum,
        (BLOCK_W, BLOCK_H),
        &mut pos_diff,
        &mut neg_diff,
    );

    if !any_pos && !any_neg {
        return Pooled {
            pos_tiles: 0,
            neg_tiles: 0,
            coherent: [0; TILES],
        };
    }

    let mut stage1_pos = [0u8; TILES];
    let mut stage1_neg = [0u8; TILES];
    let mut s1_pos_count = 0usize;
    let mut s1_neg_count = 0usize;
    let mut pos_col = [0i16; GRID_W];
    let mut neg_col = [0i16; GRID_W];
    for y in 0..GRID_H {
        let mut pos_acc = 0i16;
        let mut neg_acc = 0i16;
        let row_diff = y * STRIDE;
        let row_tile = y * GRID_W;
        for x in 0..GRID_W {
            pos_acc += pos_diff[row_diff + x];
            neg_acc += neg_diff[row_diff + x];
            pos_col[x] += pos_acc;
            neg_col[x] += neg_acc;
            let idx = row_tile + x;
            let sign = signs[idx];
            if sign > 0 && pos_col[x] > 0 {
                stage1_pos[idx] = 1;
                s1_pos_count += 1;
            } else if sign < 0 && neg_col[x] > 0 {
                stage1_neg[idx] = 1;
                s1_neg_count += 1;
            }
        }
    }

    // Stage 2: independently verify full-screen or 24×14 local-area thresholds per polarity.
    let mut coherent = [0i8; TILES];
    let pos_tiles = qualify_polarity(
        &stage1_pos,
        s1_pos_count,
        1,
        screen_minimum,
        local_minimum,
        &mut coherent,
    );
    let neg_tiles = qualify_polarity(
        &stage1_neg,
        s1_neg_count,
        -1,
        screen_minimum,
        local_minimum,
        &mut coherent,
    );

    Pooled {
        pos_tiles,
        neg_tiles,
        coherent,
    }
}

pub(crate) fn has_coherent_sign(signs: &[i8; TILES], target_sign: i8, area_percent: usize) -> bool {
    let pooled = pool_regions(signs, area_percent);
    if target_sign > 0 {
        pooled.pos_tiles > 0
    } else if target_sign < 0 {
        pooled.neg_tiles > 0
    } else {
        false
    }
}
