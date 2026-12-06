use std::env;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{self, BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Command, ExitCode, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Instant;

use safeview_core::benchmark::{run_case, CASES};
use safeview_core::{
    Analyzer, Metrics, Preset, EXTENDED, GRID_H, GRID_W, INPUT_LEN, LUMINANCE, SATURATED_RED,
};

const USAGE: &str = "Usage:
  safeview-cli --benchmark
  safeview-cli <local-video-path> [--preset standard|strict] [--fps <rate>] [--json]

By default every decoded video frame is analyzed at its native timestamps.
Passing --fps <rate> resamples via ffmpeg and may miss flicker above <rate>/2 Hz.";

struct Options {
    path: OsString,
    preset: Preset,
    fps: Option<f64>,
    json: bool,
}

struct Violation {
    start_ms: f64,
    end_ms: f64,
    peak_flashes_1s: u32,
    peak_lum_flashes_1s: u32,
    peak_red_flashes_1s: u32,
    hazard_kind: u32,
    max_area: f32,
}

impl Violation {
    fn new(start_ms: f64) -> Self {
        Self {
            start_ms,
            end_ms: start_ms,
            peak_flashes_1s: 0,
            peak_lum_flashes_1s: 0,
            peak_red_flashes_1s: 0,
            hazard_kind: 0,
            max_area: 0.0,
        }
    }

    fn extend(&mut self, metrics: Metrics, end_ms: f64) {
        self.end_ms = end_ms;
        self.hazard_kind |= metrics.hazard_kind;
        self.peak_lum_flashes_1s = self.peak_lum_flashes_1s.max(metrics.lum_flashes_1s);
        self.peak_red_flashes_1s = self.peak_red_flashes_1s.max(metrics.red_flashes_1s);
        self.peak_flashes_1s = self.peak_lum_flashes_1s.max(self.peak_red_flashes_1s);
        if metrics.hazard_kind & LUMINANCE != 0 {
            self.max_area = self.max_area.max(metrics.coherent_lum_area);
        }
        if metrics.hazard_kind & SATURATED_RED != 0 {
            self.max_area = self.max_area.max(metrics.coherent_red_area);
        }
    }
}

struct ScanSummary {
    metrics: Metrics,
    windows: Vec<Violation>,
    duration_ms: f64,
}

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    match args.next() {
        None => {
            eprintln!("{USAGE}");
            ExitCode::FAILURE
        }
        Some(arg) if arg == "--help" || arg == "-h" => {
            println!("{USAGE}");
            ExitCode::SUCCESS
        }
        Some(arg) if arg == "--benchmark" && args.next().is_none() => benchmark(),
        Some(arg) if arg.to_str().is_some_and(|s| s.starts_with("--")) && arg != "--" => {
            eprintln!("Unexpected argument {:?}\n{USAGE}", arg);
            ExitCode::FAILURE
        }
        Some(arg) => {
            let path = if arg == "--" {
                let Some(path) = args.next() else {
                    eprintln!("Missing video path\n{USAGE}");
                    return ExitCode::FAILURE;
                };
                path
            } else {
                arg
            };
            match options(path, args) {
                Ok(options) => match analyze(options) {
                    Ok(()) => ExitCode::SUCCESS,
                    Err(error) => {
                        eprintln!("safeview-cli: {error}");
                        ExitCode::FAILURE
                    }
                },
                Err(error) => {
                    eprintln!("{error}\n{USAGE}");
                    ExitCode::FAILURE
                }
            }
        }
    }
}

fn options(path: OsString, mut args: impl Iterator<Item = OsString>) -> Result<Options, String> {
    let mut options = Options {
        path,
        preset: Preset::Standard,
        fps: None,
        json: false,
    };
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--preset") => {
                options.preset = match args.next().as_deref().and_then(|arg| arg.to_str()) {
                    Some("standard") => Preset::Standard,
                    Some("strict") => Preset::Strict,
                    _ => return Err("--preset expects standard or strict".into()),
                };
            }
            Some("--fps") => {
                let parsed = args
                    .next()
                    .and_then(|arg| arg.to_str()?.parse::<f64>().ok())
                    .filter(|&fps| fps.is_finite() && fps > 0.0 && (1000.0 / fps).is_finite())
                    .ok_or("--fps expects a positive frame rate")?;
                options.fps = Some(parsed);
            }
            Some("--json") => options.json = true,
            _ => return Err(format!("Unexpected argument {arg:?}")),
        }
    }
    Ok(options)
}

fn local_ffmpeg_input(path: &OsStr) -> io::Result<OsString> {
    let meta = fs::metadata(Path::new(path)).map_err(|error| {
        io::Error::new(
            error.kind(),
            format!(
                "input must be a readable local file ({}): {error}",
                Path::new(path).display()
            ),
        )
    })?;
    if !meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("input is not a regular file: {}", Path::new(path).display()),
        ));
    }
    let mut input = OsString::from("file:");
    input.push(path);
    Ok(input)
}

fn parse_showinfo_time_base(line: &str) -> Option<(f64, f64)> {
    if !line.contains("showinfo") {
        return None;
    }
    let rest = line.split("time_base:").nth(1)?;
    let token = rest.split_whitespace().next()?.trim_end_matches(',');
    let (num, den) = token.split_once('/')?;
    let num = num.parse::<f64>().ok()?;
    let den = den.parse::<f64>().ok()?;
    if num.is_finite() && den.is_finite() && num > 0.0 && den > 0.0 {
        Some((num, den))
    } else {
        None
    }
}

/// Parses a `showinfo` per-frame line (`n:...`). Returns `Some(Some(ms))` when a valid
/// timestamp was decoded, `Some(None)` when a frame line had `NOPTS`/`N/A` (preserving
/// 1:1 alignment with stdout frames), and `None` for non-frame log lines.
fn parse_showinfo_frame_pts_ms(line: &str, time_base: Option<(f64, f64)>) -> Option<Option<f64>> {
    if !line.contains("showinfo") || !line.contains(" pts:") {
        return None;
    }
    if let Some((num, den)) = time_base {
        if let Some(token) = line
            .split(" pts:")
            .nth(1)
            .and_then(|s| s.split_whitespace().next())
        {
            if let Ok(pts) = token.parse::<i64>() {
                let ms = (pts as f64) * num * 1000.0 / den;
                if ms.is_finite() {
                    return Some(Some(ms));
                }
            }
        }
    }
    let fallback = line
        .split("pts_time:")
        .nth(1)
        .and_then(|s| s.split_whitespace().next())
        .and_then(|token| token.parse::<f64>().ok())
        .filter(|sec| sec.is_finite())
        .map(|sec| sec * 1000.0);
    Some(fallback)
}

fn analyze(options: Options) -> io::Result<()> {
    let input = local_ffmpeg_input(&options.path)?;
    let mut command = Command::new("ffmpeg");
    if let Some(fps) = options.fps {
        let filter = format!("fps={fps},scale={GRID_W}:{GRID_H}:flags=area");
        command
            .args(["-v", "error", "-i"])
            .arg(&input)
            .args([
                "-map", "0:v:0", "-vf", &filter, "-f", "rawvideo", "-pix_fmt", "rgba", "-",
            ])
            .stderr(Stdio::piped());
    } else {
        let filter = format!("scale={GRID_W}:{GRID_H}:flags=area,showinfo");
        command
            .args(["-v", "info", "-nostats", "-i"])
            .arg(&input)
            .args([
                "-map",
                "0:v:0",
                "-fps_mode",
                "passthrough",
                "-vf",
                &filter,
                "-f",
                "rawvideo",
                "-pix_fmt",
                "rgba",
                "-",
            ])
            .stderr(Stdio::piped());
    }

    let mut ffmpeg = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|error| {
            io::Error::new(error.kind(), format!("could not start ffmpeg: {error}"))
        })?;
    let stdout = ffmpeg.stdout.take().expect("ffmpeg stdout is piped");
    let stderr = ffmpeg.stderr.take().expect("ffmpeg stderr is piped");

    let (pts_tx, pts_rx) = mpsc::channel::<Option<f64>>();
    let collect_pts = options.fps.is_none();
    let stderr_thread = thread::spawn(move || -> Vec<String> {
        let mut errors = Vec::new();
        let mut time_base: Option<(f64, f64)> = None;
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            if collect_pts {
                if let Some(tb) = parse_showinfo_time_base(&line) {
                    time_base = Some(tb);
                    continue;
                }
                if let Some(frame_pts) = parse_showinfo_frame_pts_ms(&line, time_base) {
                    let _ = pts_tx.send(frame_pts);
                    continue;
                }
            }
            if errors.len() < 8
                && (line.contains("Error")
                    || line.contains("Invalid")
                    || line.contains("No such file")
                    || !collect_pts)
            {
                errors.push(line);
            }
        }
        errors
    });

    let mut frames = BufReader::new(stdout);
    let analysis = if let Some(fps) = options.fps {
        let mut index = 0u64;
        scan_frames(&mut frames, options.preset, || {
            let t = index as f64 * 1000.0 / fps;
            index += 1;
            Some(t)
        })
    } else {
        scan_frames(&mut frames, options.preset, || pts_rx.recv().ok()?)
    };

    drop(frames);
    drop(pts_rx);
    if analysis.is_err() {
        let _ = ffmpeg.kill();
    }
    let status = ffmpeg.wait();
    let stderr_lines = stderr_thread.join().unwrap_or_default();
    let summary = analysis?;
    let status = status?;
    if !status.success() {
        let detail = if stderr_lines.is_empty() {
            format!("ffmpeg exited with {status}")
        } else {
            format!("ffmpeg exited with {status}: {}", stderr_lines.join(" | "))
        };
        return Err(io::Error::other(detail));
    }
    if summary.metrics.frame_count == 0 {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "ffmpeg produced no video frames",
        ));
    }
    print_report(&options, &summary);
    Ok(())
}

fn scan_frames(
    reader: &mut impl Read,
    preset: Preset,
    mut next_raw_pts_ms: impl FnMut() -> Option<f64>,
) -> io::Result<ScanSummary> {
    let mut frame = [0; INPUT_LEN];
    let mut analyzer = Analyzer::new(preset);
    let mut windows = Vec::new();
    let mut active = None;
    let mut index = 0u64;
    let mut base_pts: Option<f64> = None;
    let mut last_time = 0.0f64;
    let mut last_step = 1000.0 / 60.0;
    loop {
        match reader.read_exact(&mut frame[..1]) {
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => break,
            result => result?,
        }
        reader.read_exact(&mut frame[1..]).map_err(|error| {
            io::Error::new(
                error.kind(),
                format!("incomplete raw RGBA frame {index}: {error}"),
            )
        })?;
        let fallback_time = if index == 0 {
            0.0
        } else {
            last_time + last_step
        };
        let time = match next_raw_pts_ms() {
            Some(raw_ms) => {
                // Anchor the first valid PTS against any leading NOPTS fallback frames so the
                // first valid frame never collides with frame 0 at timestamp 0.0.
                let origin = *base_pts.get_or_insert(raw_ms - fallback_time);
                let rel = raw_ms - origin;
                if index > 0 && rel <= last_time {
                    last_time + 0.001
                } else {
                    rel
                }
            }
            None => fallback_time,
        };
        if index > 0 && time > last_time {
            last_step = time - last_time;
        }
        last_time = time;
        index += 1;
        let metrics = analyzer.analyze_frame(&frame, time);
        if metrics.hazard_level == 2 {
            let end = time + last_step;
            active
                .get_or_insert_with(|| Violation::new(time))
                .extend(metrics, end);
        } else if let Some(window) = active.take() {
            windows.push(window);
        }
    }
    windows.extend(active);
    let duration_ms = if index == 0 {
        0.0
    } else {
        last_time + last_step
    };
    Ok(ScanSummary {
        metrics: analyzer.metrics(),
        windows,
        duration_ms,
    })
}

fn labels(kind: u32) -> impl Iterator<Item = &'static str> {
    [
        (LUMINANCE, "luminance"),
        (SATURATED_RED, "saturated-red"),
        (EXTENDED, "extended"),
    ]
    .into_iter()
    .filter_map(move |(flag, label)| (kind & flag != 0).then_some(label))
}

fn print_report(options: &Options, summary: &ScanSummary) {
    let preset = match options.preset {
        Preset::Standard => "standard",
        Preset::Strict => "strict",
    };
    let metrics = summary.metrics;
    let windows = &summary.windows;
    let effective_fps = if summary.duration_ms > 0.0 {
        metrics.frame_count as f64 / (summary.duration_ms / 1000.0)
    } else {
        0.0
    };
    if options.json {
        let sampling = if options.fps.is_some() {
            "resampled"
        } else {
            "native"
        };
        let fps_json = options
            .fps
            .map_or_else(|| "null".to_string(), |fps| format!("{fps}"));
        let max_hz = options.fps.unwrap_or(effective_fps) * 0.5;
        let max_hz_json = if max_hz > 0.0 {
            format!("{max_hz:.3}")
        } else {
            "null".to_string()
        };
        println!(
            "{{\"preset\":\"{preset}\",\"sampling\":\"{sampling}\",\"fps\":{fps_json},\"effective_fps\":{effective_fps:.3},\"max_detectable_hz\":{max_hz_json},\"frame_count\":{},\"total_flashes_detected\":{},\"violations\":[",
            metrics.frame_count, metrics.total_flashes_detected
        );
        for (i, window) in windows.iter().enumerate() {
            let hazard_types = labels(window.hazard_kind)
                .map(|label| format!("\"{label}\""))
                .collect::<Vec<_>>()
                .join(",");
            let separator = if i + 1 == windows.len() { "" } else { "," };
            println!(
                concat!(
                    "  {{\"start_ms\":{:.3},\"end_ms\":{:.3},\"peak_flashes_1s\":{},",
                    "\"peak_lum_flashes_1s\":{},\"peak_red_flashes_1s\":{},",
                    "\"hazard_kind\":{},\"hazard_types\":[{}],\"max_area\":{:.6}}}{}"
                ),
                window.start_ms,
                window.end_ms,
                window.peak_flashes_1s,
                window.peak_lum_flashes_1s,
                window.peak_red_flashes_1s,
                window.hazard_kind,
                hazard_types,
                window.max_area,
                separator
            );
        }
        println!("]}}");
    } else {
        let coverage = match options.fps {
            Some(fps) => format!("resampled at {fps} fps (covers <={:.1} Hz)", fps * 0.5),
            None => format!("native frames (~{effective_fps:.1} fps)"),
        };
        println!(
            "{} frames · {coverage} ({preset}) · {} flashes · {} violation windows",
            metrics.frame_count,
            metrics.total_flashes_detected,
            windows.len()
        );
        for window in windows {
            println!(
                "{:10.3}–{:10.3} ms   {:>2} flashes/s   {:>6.1}%   {}",
                window.start_ms,
                window.end_ms,
                window.peak_flashes_1s,
                window.max_area * 100.0,
                labels(window.hazard_kind).collect::<Vec<_>>().join(", ")
            );
        }
    }
}

fn benchmark() -> ExitCode {
    let started = Instant::now();
    let mut passed = 0;
    let mut source_violations = 0;
    let mut filtered_violations = 0;
    let mut modified_clean = 0;
    println!("Standard preset · 400 ms lookahead · fresh analyzer on filtered RGBA");
    println!(
        "{:<31} {:>7} {:>7} {:>9} {:>10} {:>8}  Result",
        "Signal", "Pairs", "Peak/s", "Raw haz.", "Damped haz.", "Changed"
    );
    for &case in CASES {
        let result = run_case(case);
        let success = result.passed(case);
        passed += usize::from(success);
        source_violations += result.source_hazard_frames;
        filtered_violations += result.filtered_hazard_frames;
        if case.hazard_kind == 0 {
            modified_clean += result.modified_frames;
        }
        println!(
            "{:<31} {:>7} {:>7} {:>9} {:>10} {:>8}  {}",
            case.name,
            result.source_flashes,
            result.peak_lum_flashes.max(result.peak_red_flashes),
            result.source_hazard_frames,
            result.filtered_hazard_frames,
            result.modified_frames,
            if success { "PASS" } else { "FAIL" }
        );
    }
    println!(
        "{passed}/{} passed · {source_violations} raw hazard frames · {filtered_violations} filtered hazard frames · {modified_clean} changed clean frames · {:.0} ms elapsed",
        CASES.len(), started.elapsed().as_secs_f64() * 1000.0
    );
    if passed == CASES.len() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn options_default_to_native_frame_rate() {
        let opts = options(OsString::from("clip.mp4"), std::iter::empty()).unwrap();
        assert!(opts.fps.is_none());
        assert_eq!(opts.preset, Preset::Standard);
        assert!(!opts.json);

        let custom = options(
            OsString::from("clip.mp4"),
            ["--preset", "strict", "--fps", "60", "--json"]
                .into_iter()
                .map(OsString::from),
        )
        .unwrap();
        assert_eq!(custom.fps, Some(60.0));
        assert_eq!(custom.preset, Preset::Strict);
        assert!(custom.json);
    }

    #[test]
    fn parse_showinfo_extracts_exact_pts_and_preserves_nopts_alignment() {
        let tb = parse_showinfo_time_base(
            "[Parsed_showinfo_1 @ 0x1] config in time_base: 1/15360, frame_rate: 60/1",
        )
        .unwrap();
        assert_eq!(tb, (1.0, 15360.0));
        let line = "[Parsed_showinfo_1 @ 0x1] n:   1 pts:    256 pts_time:0.0166667 duration:256";
        let pts = parse_showinfo_frame_pts_ms(line, Some(tb))
            .unwrap()
            .unwrap();
        assert!((pts - 1000.0 / 60.0).abs() < 1e-9);
        assert_eq!(
            parse_showinfo_frame_pts_ms(
                "[Parsed_showinfo_1] n:   2 pts: NOPTS pts_time:NOPTS",
                Some(tb)
            ),
            Some(None)
        );
        assert!(parse_showinfo_frame_pts_ms("unrelated ffmpeg log", Some(tb)).is_none());
    }

    #[test]
    fn local_ffmpeg_input_rejects_urls_and_prefixes_local_files() {
        assert!(local_ffmpeg_input(OsStr::new("https://example.com/video.mp4")).is_err());
        let cargo_toml = Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        let prefixed = local_ffmpeg_input(cargo_toml.as_os_str()).unwrap();
        assert!(prefixed.to_string_lossy().starts_with("file:"));
    }

    #[test]
    fn native_60fps_alternating_strobe_is_not_aliased_away() {
        let mut raw = Vec::with_capacity(60 * INPUT_LEN);
        for i in 0..60 {
            let value = if i % 2 == 0 { 255u8 } else { 0u8 };
            for _ in 0..(INPUT_LEN / 4) {
                raw.extend_from_slice(&[value, value, value, 255]);
            }
        }
        let mut idx = 0u64;
        let summary = scan_frames(&mut Cursor::new(raw), Preset::Standard, || {
            let t = idx as f64 * 1000.0 / 60.0;
            idx += 1;
            Some(t)
        })
        .unwrap();
        assert!(!summary.windows.is_empty());
        assert_eq!(summary.windows[0].peak_flashes_1s, 29);
    }

    #[test]
    fn leading_nopts_frame_does_not_discard_subsequent_valid_frame() {
        let mut raw = Vec::with_capacity(4 * INPUT_LEN);
        for i in 0..4 {
            let value = if i % 2 == 0 { 0u8 } else { 255u8 };
            for _ in 0..(INPUT_LEN / 4) {
                raw.extend_from_slice(&[value, value, value, 255]);
            }
        }
        let mut pts = [
            None,
            Some(1000.0),
            Some(1000.0 + 1000.0 / 60.0),
            Some(1000.0 + 2000.0 / 60.0),
        ]
        .into_iter();
        let summary = scan_frames(&mut Cursor::new(raw), Preset::Standard, || {
            pts.next().flatten()
        })
        .unwrap();
        assert_eq!(summary.metrics.frame_count, 4);
    }
}
