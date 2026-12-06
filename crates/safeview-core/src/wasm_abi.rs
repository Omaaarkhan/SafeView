use core::{cell::UnsafeCell, mem::MaybeUninit, panic::PanicInfo, ptr};

use crate::{Analyzer, Preset, RgbaFrame, GRID_H, GRID_W, INPUT_LEN, TILES};

const METRICS_LEN: usize = 16;

struct State {
    initialized: UnsafeCell<bool>,
    analyzer: UnsafeCell<MaybeUninit<Analyzer>>,
    input: UnsafeCell<RgbaFrame>,
    metrics: UnsafeCell<[f32; METRICS_LEN]>,
    heatmap: UnsafeCell<[u8; TILES]>,
}

// The ABI is for unshared wasm32 memory and synchronous calls from one JS worker.
// It makes no host calls, so callers cannot re-enter while a Rust borrow is live.
#[cfg(target_feature = "atomics")]
compile_error!("SafeView's wasm ABI requires unshared memory");
unsafe impl Sync for State {}

// Instance-local, zero-filled static storage. Initialize the analyzer and safe
// output defaults lazily so the generated WASM carries no large data image.
static STATE: State = State {
    initialized: UnsafeCell::new(false),
    analyzer: UnsafeCell::new(MaybeUninit::zeroed()),
    input: UnsafeCell::new([0; INPUT_LEN]),
    metrics: UnsafeCell::new([0.0; METRICS_LEN]),
    heatmap: UnsafeCell::new([0; TILES]),
};

fn update(analyzer: &Analyzer) {
    unsafe {
        STATE.metrics.get().write(analyzer.metrics().to_abi_array());
        STATE.heatmap.get().write(*analyzer.heatmap());
    }
}

fn with_analyzer<T>(operation: impl FnOnce(&mut Analyzer) -> T) -> T {
    unsafe {
        let analyzer = STATE.analyzer.get().cast::<Analyzer>();
        if !STATE.initialized.get().read() {
            analyzer.write(Analyzer::new(Preset::Standard));
            update(&*analyzer);
            STATE.initialized.get().write(true);
        }
        operation(&mut *analyzer)
    }
}

#[panic_handler]
fn panic(_: &PanicInfo<'_>) -> ! {
    core::arch::wasm32::unreachable()
}

#[no_mangle]
pub extern "C" fn safeview_grid_w() -> u32 {
    GRID_W as u32
}

#[no_mangle]
pub extern "C" fn safeview_grid_h() -> u32 {
    GRID_H as u32
}

#[no_mangle]
pub extern "C" fn safeview_reset(preset: u32) {
    with_analyzer(|analyzer| {
        *analyzer = Analyzer::new(Preset::from_abi(preset));
        unsafe { ptr::write_bytes(STATE.input.get().cast::<u8>(), 0, INPUT_LEN) };
        update(analyzer);
    });
}

#[no_mangle]
pub extern "C" fn safeview_set_preset(preset: u32) {
    with_analyzer(|analyzer| {
        analyzer.set_preset(Preset::from_abi(preset));
        update(analyzer);
    });
}

#[no_mangle]
pub extern "C" fn safeview_set_lookahead_ms(ms: f32) {
    with_analyzer(|analyzer| analyzer.set_lookahead_ms(ms));
}

#[no_mangle]
pub extern "C" fn safeview_flush_cut() {
    with_analyzer(|analyzer| {
        analyzer.flush_cut();
        update(analyzer);
    });
}

#[no_mangle]
pub extern "C" fn safeview_input_ptr() -> *mut u8 {
    STATE.input.get().cast()
}

#[no_mangle]
pub extern "C" fn safeview_input_len() -> u32 {
    INPUT_LEN as u32
}

#[no_mangle]
pub extern "C" fn safeview_analyze_frame(timestamp_ms: f64) -> u32 {
    with_analyzer(|analyzer| {
        let input = unsafe { &*STATE.input.get() };
        let metrics = analyzer.analyze_frame(input, timestamp_ms);
        update(analyzer);
        metrics.hazard_level
    })
}

#[no_mangle]
pub extern "C" fn safeview_metrics_ptr() -> *const f32 {
    with_analyzer(|_| {});
    STATE.metrics.get().cast()
}

#[no_mangle]
pub extern "C" fn safeview_metrics_len() -> u32 {
    METRICS_LEN as u32
}

#[no_mangle]
pub extern "C" fn safeview_heatmap_ptr() -> *const u8 {
    STATE.heatmap.get().cast()
}

#[no_mangle]
pub extern "C" fn safeview_heatmap_len() -> u32 {
    TILES as u32
}
