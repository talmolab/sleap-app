//! Crisp anti-aliased text rendering onto `tiny_skia::Pixmap` using `fontdue`.
//!
//! Loads standard system UI fonts at runtime (Segoe UI on Windows, SF Pro /
//! Helvetica / Arial on macOS, DejaVu / Liberation on Linux) and caches them
//! process-wide. Falls back to a clean built-in 5x7 bitmap font if no system
//! TrueType font can be read (e.g., ultra-restricted sandbox environments).

use std::sync::OnceLock;

use fontdue::{Font, FontSettings};
use tiny_skia::{Color, Pixmap};

pub struct FontSet {
    regular: Option<Font>,
    bold: Option<Font>,
}

static FONTS: OnceLock<FontSet> = OnceLock::new();

pub fn fonts() -> &'static FontSet {
    FONTS.get_or_init(load_system_fonts)
}

fn load_font_from_candidates(candidates: &[&str]) -> Option<Font> {
    let settings = FontSettings {
        scale: 40.0,
        ..FontSettings::default()
    };
    for path in candidates {
        if let Ok(bytes) = std::fs::read(path) {
            if let Ok(font) = Font::from_bytes(bytes, settings) {
                return Some(font);
            }
        }
    }
    None
}

fn load_system_fonts() -> FontSet {
    #[cfg(windows)]
    let (reg_paths, bold_paths): (&[&str], &[&str]) = (
        &[
            r"C:\Windows\Fonts\segoeui.ttf",
            r"C:\Windows\Fonts\arial.ttf",
            r"C:\Windows\Fonts\calibri.ttf",
            r"C:\Windows\Fonts\tahoma.ttf",
        ],
        &[
            r"C:\Windows\Fonts\segoeuib.ttf",
            r"C:\Windows\Fonts\segoeuisb.ttf",
            r"C:\Windows\Fonts\arialbd.ttf",
            r"C:\Windows\Fonts\calibrib.ttf",
        ],
    );

    #[cfg(target_os = "macos")]
    let (reg_paths, bold_paths): (&[&str], &[&str]) = (
        &[
            "/System/Library/Fonts/SFNS.ttf",
            "/System/Library/Fonts/Supplemental/Arial.ttf",
            "/System/Library/Fonts/Helvetica.ttc",
        ],
        &[
            "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
            "/System/Library/Fonts/SFNS.ttf",
            "/System/Library/Fonts/Helvetica.ttc",
        ],
    );

    #[cfg(not(any(windows, target_os = "macos")))]
    let (reg_paths, bold_paths): (&[&str], &[&str]) = (
        &[
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
        ],
        &[
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
        ],
    );

    let regular = load_font_from_candidates(reg_paths);
    let bold = load_font_from_candidates(bold_paths).or_else(|| {
        // Reload regular if bold wasn't separately available.
        load_font_from_candidates(reg_paths)
    });

    FontSet { regular, bold }
}

impl FontSet {
    fn pick(&self, bold: bool) -> Option<&Font> {
        if bold {
            self.bold.as_ref().or(self.regular.as_ref())
        } else {
            self.regular.as_ref().or(self.bold.as_ref())
        }
    }

    /// Measure `(width, height)` in pixels for a single-line string.
    pub fn measure(&self, text: &str, size_px: f32, bold: bool) -> (f32, f32) {
        if let Some(font) = self.pick(bold) {
            let mut w = 0.0f32;
            let mut prev: Option<char> = None;
            for ch in text.chars() {
                if let Some(p) = prev {
                    if let Some(k) = font.horizontal_kern(p, ch, size_px) {
                        w += k;
                    }
                }
                let m = font.metrics(ch, size_px);
                w += m.advance_width;
                prev = Some(ch);
            }
            let h = font
                .horizontal_line_metrics(size_px)
                .map(|lm| lm.ascent - lm.descent)
                .unwrap_or(size_px * 1.15);
            (w, h)
        } else {
            let scale = (size_px / 7.5).max(1.0);
            let w = text.chars().count() as f32 * 6.0 * scale;
            (w, 7.0 * scale)
        }
    }

    /// Truncate `text` with `...` (end or middle) so it fits within `max_width`.
    pub fn fit_text(&self, text: &str, size_px: f32, bold: bool, max_width: f32, middle: bool) -> String {
        if max_width <= 4.0 {
            return String::new();
        }
        if self.measure(text, size_px, bold).0 <= max_width {
            return text.to_string();
        }
        let chars: Vec<char> = text.chars().collect();
        let ellipsis = "...";
        let ell_w = self.measure(ellipsis, size_px, bold).0;
        if ell_w >= max_width || chars.len() <= 3 {
            return ellipsis.to_string();
        }
        if middle {
            let mut keep = chars.len() - 1;
            while keep >= 2 {
                let left = keep.div_ceil(2);
                let right = keep - left;
                let mut cand = String::with_capacity(keep + 3);
                cand.extend(&chars[..left]);
                cand.push_str(ellipsis);
                cand.extend(&chars[chars.len() - right..]);
                if self.measure(&cand, size_px, bold).0 <= max_width {
                    return cand;
                }
                keep -= 1;
            }
            ellipsis.to_string()
        } else {
            let mut keep = chars.len() - 1;
            while keep >= 1 {
                let mut cand: String = chars[..keep].iter().collect();
                cand.push_str(ellipsis);
                if self.measure(&cand, size_px, bold).0 <= max_width {
                    return cand;
                }
                keep -= 1;
            }
            ellipsis.to_string()
        }
    }

    /// Draw single-line text whose top-left bounding box starts at `(x, y)`.
    /// Returns the advance width drawn.
    pub fn draw(
        &self,
        pixmap: &mut Pixmap,
        text: &str,
        x: f32,
        y: f32,
        size_px: f32,
        bold: bool,
        color: Color,
    ) -> f32 {
        let Some(font) = self.pick(bold) else {
            return draw_fallback_text(pixmap, text, x, y, size_px, color);
        };

        let ascent = font
            .horizontal_line_metrics(size_px)
            .map(|lm| lm.ascent)
            .unwrap_or(size_px * 0.82);
        let baseline = y + ascent;

        let pw = pixmap.width() as i32;
        let ph = pixmap.height() as i32;
        let pixels = pixmap.data_mut();

        let sr = (color.red().clamp(0.0, 1.0) * 255.0).round();
        let sg = (color.green().clamp(0.0, 1.0) * 255.0).round();
        let sb = (color.blue().clamp(0.0, 1.0) * 255.0).round();
        let sa_base = color.alpha().clamp(0.0, 1.0);

        let mut pen_x = x;
        let mut prev: Option<char> = None;

        for ch in text.chars() {
            if let Some(p) = prev {
                if let Some(k) = font.horizontal_kern(p, ch, size_px) {
                    pen_x += k;
                }
            }
            let (metrics, bitmap) = font.rasterize(ch, size_px);
            if metrics.width > 0 && metrics.height > 0 {
                let gx0 = (pen_x + metrics.xmin as f32).round() as i32;
                let gy0 = (baseline - metrics.height as f32 - metrics.ymin as f32).round() as i32;

                for row in 0..metrics.height {
                    let py = gy0 + row as i32;
                    if py < 0 || py >= ph {
                        continue;
                    }
                    let row_off = row * metrics.width;
                    let dst_row = (py as usize) * (pw as usize) * 4;
                    for col in 0..metrics.width {
                        let px = gx0 + col as i32;
                        if px < 0 || px >= pw {
                            continue;
                        }
                        let cov = bitmap[row_off + col];
                        if cov == 0 {
                            continue;
                        }
                        let a = (cov as f32 / 255.0) * sa_base;
                        if a <= 0.001 {
                            continue;
                        }
                        let idx = dst_row + (px as usize) * 4;
                        // tiny-skia Pixmap stores premultiplied RGBA
                        let inv_a = 1.0 - a;
                        let dr = pixels[idx] as f32;
                        let dg = pixels[idx + 1] as f32;
                        let db = pixels[idx + 2] as f32;
                        let da = pixels[idx + 3] as f32;

                        pixels[idx] = (sr * a + dr * inv_a).clamp(0.0, 255.0) as u8;
                        pixels[idx + 1] = (sg * a + dg * inv_a).clamp(0.0, 255.0) as u8;
                        pixels[idx + 2] = (sb * a + db * inv_a).clamp(0.0, 255.0) as u8;
                        pixels[idx + 3] = (255.0 * a + da * inv_a).clamp(0.0, 255.0) as u8;
                    }
                }
            }
            pen_x += metrics.advance_width;
            prev = Some(ch);
        }

        pen_x - x
    }
}

/// Minimal 5x7 ASCII bitmap fallback when no system TTF font is accessible.
fn draw_fallback_text(
    pixmap: &mut Pixmap,
    text: &str,
    x: f32,
    y: f32,
    size_px: f32,
    color: Color,
) -> f32 {
    let scale = (size_px / 7.5).max(1.0).round() as i32;
    let pw = pixmap.width() as i32;
    let ph = pixmap.height() as i32;
    let pixels = pixmap.data_mut();
    let sr = (color.red().clamp(0.0, 1.0) * 255.0) as f32;
    let sg = (color.green().clamp(0.0, 1.0) * 255.0) as f32;
    let sb = (color.blue().clamp(0.0, 1.0) * 255.0) as f32;
    let sa = color.alpha().clamp(0.0, 1.0);
    let inv_a = 1.0 - sa;

    let mut pen_x = x.round() as i32;
    let y0 = y.round() as i32;
    for ch in text.chars() {
        let glyph = glyph_5x7(ch.to_ascii_uppercase());
        for (r, &bits) in glyph.iter().enumerate() {
            for c in 0..5 {
                if (bits >> (4 - c)) & 1 == 1 {
                    for sy in 0..scale {
                        let py = y0 + (r as i32) * scale + sy;
                        if py < 0 || py >= ph {
                            continue;
                        }
                        for sx in 0..scale {
                            let px = pen_x + (c as i32) * scale + sx;
                            if px < 0 || px >= pw {
                                continue;
                            }
                            let idx = ((py as usize) * (pw as usize) + (px as usize)) * 4;
                            pixels[idx] = (sr * sa + pixels[idx] as f32 * inv_a) as u8;
                            pixels[idx + 1] = (sg * sa + pixels[idx + 1] as f32 * inv_a) as u8;
                            pixels[idx + 2] = (sb * sa + pixels[idx + 2] as f32 * inv_a) as u8;
                            pixels[idx + 3] = (255.0 * sa + pixels[idx + 3] as f32 * inv_a) as u8;
                        }
                    }
                }
            }
        }
        pen_x += 6 * scale;
    }
    (pen_x - x.round() as i32) as f32
}

fn glyph_5x7(c: char) -> [u8; 7] {
    match c {
        '0' => [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
        '1' => [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
        '2' => [0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F],
        '3' => [0x1E, 0x01, 0x01, 0x0E, 0x01, 0x01, 0x1E],
        '4' => [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
        '5' => [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
        '6' => [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E],
        '7' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
        '8' => [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
        '9' => [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],
        'A' => [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'B' => [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E],
        'C' => [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E],
        'D' => [0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C],
        'E' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F],
        'F' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10],
        'G' => [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F],
        'H' => [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'I' => [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
        'J' => [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0C],
        'K' => [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
        'L' => [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F],
        'M' => [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11],
        'N' => [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
        'O' => [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'P' => [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10],
        'Q' => [0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D],
        'R' => [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11],
        'S' => [0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E],
        'T' => [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        'U' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'V' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04],
        'W' => [0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11],
        'X' => [0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11],
        'Y' => [0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04],
        'Z' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F],
        '.' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x0C, 0x0C],
        '-' => [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00],
        '/' => [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
        ':' => [0x00, 0x0C, 0x0C, 0x00, 0x0C, 0x0C, 0x00],
        ' ' => [0x00; 7],
        _ => [0x00, 0x0E, 0x0A, 0x0A, 0x0E, 0x00, 0x00],
    }
}
