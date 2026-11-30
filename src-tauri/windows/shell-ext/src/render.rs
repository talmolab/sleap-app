//! Pure-Rust image decoder, pose/skeleton vector rasterizer, thumbnail builder,
//! and interactive Preview Pane renderer shared across Windows Shell Extensions
//! and cross-platform visual tests.

use std::f32::consts::TAU;

use slp_ql_core::reader::SlpDocument;
use slp_ql_core::types::{
    DecodedImage, FramePoses, PreviewFrameEntry, SkeletonInfo, SlpSummary,
};
use tiny_skia::{
    Color, FillRule, FilterQuality, LineCap, LineJoin, Paint, Path, PathBuilder, Pixmap,
    PixmapPaint, Rect, Stroke, StrokeDash, Transform,
};

use crate::text::fonts;

/// Standard SLEAP 10-color track/instance palette (matches macOS Quick Look & sleap-io.js).
const SLEAP_PALETTE: [(u8, u8, u8); 10] = [
    (31, 120, 181),  // blue
    (255, 128, 13),  // orange
    (43, 161, 43),   // green
    (214, 38, 41),   // red
    (148, 102, 189), // purple
    (140, 87, 74),   // brown
    (227, 120, 194), // pink
    (23, 191, 207),  // cyan
    (189, 189, 33),  // olive
    (173, 199, 232), // light blue
];

fn palette_color(idx: usize, alpha: u8) -> Color {
    let (r, g, b) = SLEAP_PALETTE[idx % SLEAP_PALETTE.len()];
    Color::from_rgba8(r, g, b, alpha)
}

#[derive(Clone)]
pub struct LoadedImage {
    pub pixmap: Pixmap,
    pub orig_width: u32,
    pub orig_height: u32,
    pub is_preview: bool,
}

/// Decode `DecodedImage` (encoded PNG/JPEG or raw 1/3/4-channel bytes) into a
/// premultiplied RGBA `tiny_skia::Pixmap`.
pub fn decode_image(img: &DecodedImage) -> Option<LoadedImage> {
    let (w, h, mut rgba) = if img.kind == 0 {
        let dyn_img = image::load_from_memory(&img.bytes).ok()?;
        let mut rgba_img = dyn_img.to_rgba8();
        if img.is_bgr {
            for px in rgba_img.pixels_mut() {
                px.0.swap(0, 2);
            }
        }
        let (w, h) = rgba_img.dimensions();
        (w, h, rgba_img.into_raw())
    } else {
        let w = u32::try_from(img.width).ok()?;
        let h = u32::try_from(img.height).ok()?;
        let ch = usize::try_from(img.channels).ok()?;
        if w == 0 || h == 0 || ch == 0 {
            return None;
        }
        let n = (w as usize).checked_mul(h as usize)?;
        if img.bytes.len() < n.checked_mul(ch)? {
            return None;
        }
        let mut rgba = vec![255u8; n * 4];
        if ch == 1 {
            for i in 0..n {
                let v = img.bytes[i];
                let d = i * 4;
                rgba[d] = v;
                rgba[d + 1] = v;
                rgba[d + 2] = v;
            }
        } else if ch >= 3 {
            for i in 0..n {
                let s = i * ch;
                let d = i * 4;
                let c0 = img.bytes[s];
                let c1 = img.bytes[s + 1];
                let c2 = img.bytes[s + 2];
                if img.is_bgr {
                    rgba[d] = c2;
                    rgba[d + 1] = c1;
                    rgba[d + 2] = c0;
                } else {
                    rgba[d] = c0;
                    rgba[d + 1] = c1;
                    rgba[d + 2] = c2;
                }
                if ch >= 4 {
                    rgba[d + 3] = img.bytes[s + 3];
                }
            }
        } else {
            return None;
        }
        (w, h, rgba)
    };

    if w == 0 || h == 0 {
        return None;
    }

    // Premultiply alpha for tiny-skia Pixmap
    for px in rgba.chunks_exact_mut(4) {
        let a = px[3];
        if a == 0 {
            px[0] = 0;
            px[1] = 0;
            px[2] = 0;
        } else if a < 255 {
            let a16 = a as u16;
            px[0] = ((px[0] as u16 * a16 + 127) / 255) as u8;
            px[1] = ((px[1] as u16 * a16 + 127) / 255) as u8;
            px[2] = ((px[2] as u16 * a16 + 127) / 255) as u8;
        }
    }

    let size = tiny_skia::IntSize::from_wh(w, h)?;
    let pixmap = Pixmap::from_vec(rgba, size)?;
    let orig_width = if img.orig_width > 0 {
        img.orig_width as u32
    } else {
        w
    };
    let orig_height = if img.orig_height > 0 {
        img.orig_height as u32
    } else {
        h
    };
    Some(LoadedImage {
        pixmap,
        orig_width,
        orig_height,
        is_preview: img.is_preview,
    })
}

/// Convert premultiplied RGBA `Pixmap` bytes into premultiplied BGRA (Windows 32-bit DIB order).
pub fn pixmap_to_bgra(pixmap: &Pixmap) -> Vec<u8> {
    let src = pixmap.data();
    let mut out = vec![0u8; src.len()];
    for (s, d) in src.chunks_exact(4).zip(out.chunks_exact_mut(4)) {
        d[0] = s[2]; // B
        d[1] = s[1]; // G
        d[2] = s[0]; // R
        d[3] = s[3]; // A
    }
    out
}

// ---------------------------------------------------------------------------
// Adaptive Pose Metrics & Geometry Helpers (mirrors macOS Quick Look)
// ---------------------------------------------------------------------------

struct PoseDrawMetrics {
    node_radius: f32,
    node_stroke_width: f32,
    edge_width: f32,
    bbox_width: f32,
}

fn adaptive_pose_metrics(
    poses: &FramePoses,
    skeletons: &[SkeletonInfo],
    scale_x: f32,
    scale_y: f32,
    min_radius: f32,
    max_radius: f32,
) -> PoseDrawMetrics {
    let mut edge_lengths: Vec<f32> = Vec::new();
    let mut fallback_spans: Vec<f32> = Vec::new();

    for inst in &poses.instances {
        let skel = skeletons
            .get(inst.skeleton_idx)
            .or_else(|| skeletons.first());
        if let Some(skel) = skel {
            for edge in &skel.edges {
                let (a, b) = (edge[0], edge[1]);
                if a < inst.points.len() && b < inst.points.len() {
                    let (pa, pb) = (&inst.points[a], &inst.points[b]);
                    if pa.visible && pb.visible {
                        let dx = (pb.x - pa.x) as f32 * scale_x;
                        let dy = (pb.y - pa.y) as f32 * scale_y;
                        let len = dx.hypot(dy);
                        if len > 0.5 {
                            edge_lengths.push(len);
                        }
                    }
                }
            }
        }

        let mut min_x = f32::INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut max_y = f32::NEG_INFINITY;
        let mut vis_count = 0usize;
        for pt in &inst.points {
            if pt.visible {
                let x = pt.x as f32 * scale_x;
                let y = pt.y as f32 * scale_y;
                min_x = min_x.min(x);
                min_y = min_y.min(y);
                max_x = max_x.max(x);
                max_y = max_y.max(y);
                vis_count += 1;
            }
        }
        if vis_count >= 2 {
            let diag = (max_x - min_x).hypot(max_y - min_y);
            if diag > 1.0 {
                fallback_spans.push(diag / (vis_count as f32).sqrt());
            }
        }
    }

    let ref_len = if !edge_lengths.is_empty() {
        edge_lengths.sort_by(|a, b| a.total_cmp(b));
        let idx = ((edge_lengths.len() - 1) as f64 * 0.35) as usize;
        edge_lengths[idx]
    } else if !fallback_spans.is_empty() {
        fallback_spans.sort_by(|a, b| a.total_cmp(b));
        fallback_spans[fallback_spans.len() / 2]
    } else {
        24.0
    };

    let r = (ref_len * 0.115).clamp(min_radius, max_radius);
    let edge_w = (r * 0.58).clamp(0.85, 2.0);
    let stroke_w = (r * 0.22).clamp(0.35, 0.85);
    let bbox_w = (edge_w * 1.05).clamp(1.0, 1.8);
    PoseDrawMetrics {
        node_radius: r,
        node_stroke_width: stroke_w,
        edge_width: edge_w,
        bbox_width: bbox_w,
    }
}

fn compute_content_bounds(
    image: Option<&LoadedImage>,
    poses: Option<&FramePoses>,
) -> (f64, f64, f64, f64) {
    if let Some(loaded) = image {
        if loaded.orig_width > 0 && loaded.orig_height > 0 {
            return (loaded.orig_width as f64, loaded.orig_height as f64, 0.0, 0.0);
        }
    }
    if let Some(p) = poses {
        if let (Some(w), Some(h)) = (p.width, p.height) {
            if w > 0 && h > 0 {
                return (w as f64, h as f64, 0.0, 0.0);
            }
        }
    }
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    if let Some(p) = poses {
        for inst in &p.instances {
            for pt in &inst.points {
                if pt.visible {
                    min_x = min_x.min(pt.x);
                    min_y = min_y.min(pt.y);
                    max_x = max_x.max(pt.x);
                    max_y = max_y.max(pt.y);
                }
            }
        }
        for bb in &p.bboxes {
            min_x = min_x.min(bb.x1.min(bb.x2));
            min_y = min_y.min(bb.y1.min(bb.y2));
            max_x = max_x.max(bb.x1.max(bb.x2));
            max_y = max_y.max(bb.y1.max(bb.y2));
        }
    }
    if min_x.is_finite() && max_x > min_x && max_y > min_y {
        let pad = (max_x - min_x).max(max_y - min_y) * 0.2;
        return (
            (max_x - min_x) + pad * 2.0,
            (max_y - min_y) + pad * 2.0,
            min_x - pad,
            min_y - pad,
        );
    }
    (512.0, 512.0, 0.0, 0.0)
}

// ---------------------------------------------------------------------------
// Primitive Drawing Helpers
// ---------------------------------------------------------------------------

fn rounded_rect_path(x: f32, y: f32, w: f32, h: f32, r: f32) -> Option<Path> {
    if w <= 0.0 || h <= 0.0 {
        return None;
    }
    let r = r.min(w * 0.5).min(h * 0.5).max(0.0);
    if r <= 0.01 {
        let rect = Rect::from_xywh(x, y, w, h)?;
        return Some(PathBuilder::from_rect(rect));
    }
    // Cubic Bezier approximation of quarter circle: k ≈ 0.55228475
    let k = r * 0.5522848;
    let x1 = x + w;
    let y1 = y + h;
    let mut pb = PathBuilder::new();
    pb.move_to(x + r, y);
    pb.line_to(x1 - r, y);
    pb.cubic_to(x1 - r + k, y, x1, y + r - k, x1, y + r);
    pb.line_to(x1, y1 - r);
    pb.cubic_to(x1, y1 - r + k, x1 - r + k, y1, x1 - r, y1);
    pb.line_to(x + r, y1);
    pb.cubic_to(x + r - k, y1, x, y1 - r + k, x, y1 - r);
    pb.line_to(x, y + r);
    pb.cubic_to(x, y + r - k, x + r - k, y, x + r, y);
    pb.close();
    pb.finish()
}

fn fill_rect(pixmap: &mut Pixmap, x: f32, y: f32, w: f32, h: f32, color: Color) {
    let Some(rect) = Rect::from_xywh(x, y, w, h) else {
        return;
    };
    let mut paint = Paint::default();
    paint.set_color(color);
    paint.anti_alias = false;
    pixmap.fill_rect(rect, &paint, Transform::identity(), None);
}

fn fill_rounded_rect(pixmap: &mut Pixmap, x: f32, y: f32, w: f32, h: f32, r: f32, color: Color) {
    let Some(path) = rounded_rect_path(x, y, w, h, r) else {
        return;
    };
    let mut paint = Paint::default();
    paint.set_color(color);
    paint.anti_alias = true;
    pixmap.fill_path(&path, &paint, FillRule::Winding, Transform::identity(), None);
}

fn stroke_rounded_rect(
    pixmap: &mut Pixmap,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    r: f32,
    width: f32,
    color: Color,
) {
    let Some(path) = rounded_rect_path(x, y, w, h, r) else {
        return;
    };
    let mut paint = Paint::default();
    paint.set_color(color);
    paint.anti_alias = true;
    let stroke = Stroke {
        width,
        ..Stroke::default()
    };
    pixmap.stroke_path(&path, &paint, &stroke, Transform::identity(), None);
}

fn draw_line(
    pixmap: &mut Pixmap,
    x0: f32,
    y0: f32,
    x1: f32,
    y1: f32,
    width: f32,
    color: Color,
    dash: Option<&[f32]>,
) {
    let mut pb = PathBuilder::new();
    pb.move_to(x0, y0);
    pb.line_to(x1, y1);
    let Some(path) = pb.finish() else { return };
    let mut paint = Paint::default();
    paint.set_color(color);
    paint.anti_alias = true;
    let stroke = Stroke {
        width,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        dash: dash.and_then(|d| StrokeDash::new(d.to_vec(), 0.0)),
        ..Stroke::default()
    };
    pixmap.stroke_path(&path, &paint, &stroke, Transform::identity(), None);
}

fn draw_circle(
    pixmap: &mut Pixmap,
    cx: f32,
    cy: f32,
    r: f32,
    fill: Color,
    stroke_color: Option<(Color, f32)>,
) {
    let Some(path) = PathBuilder::from_circle(cx, cy, r) else {
        return;
    };
    let mut paint = Paint::default();
    paint.set_color(fill);
    paint.anti_alias = true;
    pixmap.fill_path(&path, &paint, FillRule::Winding, Transform::identity(), None);
    if let Some((sc, sw)) = stroke_color {
        if sw > 0.05 {
            paint.set_color(sc);
            let stroke = Stroke {
                width: sw,
                ..Stroke::default()
            };
            pixmap.stroke_path(&path, &paint, &stroke, Transform::identity(), None);
        }
    }
}

fn draw_pill_badge(
    pixmap: &mut Pixmap,
    x: f32,
    y: f32,
    text: &str,
    font_size: f32,
    bold: bool,
    bg: Color,
    fg: Color,
    border: Option<(Color, f32)>,
) -> (f32, f32) {
    let f = fonts();
    let (tw, th) = f.measure(text, font_size, bold);
    let pad_x = (font_size * 0.62).max(5.0);
    let pad_y = (font_size * 0.28).max(2.5);
    let pw = tw + pad_x * 2.0;
    let ph = th + pad_y * 2.0;
    let radius = ph * 0.48;
    fill_rounded_rect(pixmap, x, y, pw, ph, radius, bg);
    if let Some((bc, bw)) = border {
        stroke_rounded_rect(pixmap, x, y, pw, ph, radius, bw, bc);
    }
    f.draw(pixmap, text, x + pad_x, y + pad_y, font_size, bold, fg);
    (pw, ph)
}

fn draw_wireframe_grid(pixmap: &mut Pixmap, rect: Rect, line_w: f32) {
    let grid_color = Color::from_rgba8(255, 255, 255, 20);
    for i in 1..4 {
        let gx = rect.x() + rect.width() * (i as f32) / 4.0;
        draw_line(
            pixmap,
            gx,
            rect.y(),
            gx,
            rect.bottom(),
            line_w,
            grid_color,
            None,
        );
        let gy = rect.y() + rect.height() * (i as f32) / 4.0;
        draw_line(
            pixmap,
            rect.x(),
            gy,
            rect.right(),
            gy,
            line_w,
            grid_color,
            None,
        );
    }
}

fn draw_frame_and_overlays(
    pixmap: &mut Pixmap,
    dest: Rect,
    image: Option<&LoadedImage>,
    poses: Option<&FramePoses>,
    skeletons: &[SkeletonInfo],
    show_poses: bool,
    show_bboxes: bool,
    min_r: f32,
    max_r: f32,
) {
    let (src_w, src_h, origin_x, origin_y) = compute_content_bounds(image, poses);
    let aspect = (src_w / src_h.max(1.0)) as f32;

    let (draw_w, draw_h) = if dest.width() / dest.height().max(1.0) > aspect {
        let h = dest.height();
        (h * aspect, h)
    } else {
        let w = dest.width();
        (w, w / aspect.max(0.01))
    };
    let draw_x = dest.x() + (dest.width() - draw_w) * 0.5;
    let draw_y = dest.y() + (dest.height() - draw_h) * 0.5;
    let Some(img_rect) = Rect::from_xywh(draw_x, draw_y, draw_w, draw_h) else {
        return;
    };

    if let Some(loaded) = image {
        let sx = draw_w / (loaded.pixmap.width().max(1) as f32);
        let sy = draw_h / (loaded.pixmap.height().max(1) as f32);
        let transform = Transform::from_scale(sx, sy).post_translate(draw_x, draw_y);
        let paint = PixmapPaint {
            opacity: 1.0,
            blend_mode: tiny_skia::BlendMode::SourceOver,
            quality: FilterQuality::Bilinear,
        };
        pixmap.draw_pixmap(0, 0, loaded.pixmap.as_ref(), &paint, transform, None);
    } else {
        draw_wireframe_grid(pixmap, img_rect, (draw_w / 256.0).max(1.0));
    }

    let Some(poses) = poses else { return };
    if !show_poses && !show_bboxes {
        return;
    }

    let scale_x = draw_w / (src_w.max(1.0) as f32);
    let scale_y = draw_h / (src_h.max(1.0) as f32);
    let map_pt = |x: f64, y: f64| -> (f32, f32) {
        (
            draw_x + (x - origin_x) as f32 * scale_x,
            draw_y + (y - origin_y) as f32 * scale_y,
        )
    };

    let metrics = adaptive_pose_metrics(poses, skeletons, scale_x, scale_y, min_r, max_r);

    // Bounding boxes
    if show_bboxes {
        for (b_idx, bb) in poses.bboxes.iter().enumerate() {
            let (x1, y1) = map_pt(bb.x1, bb.y1);
            let (x2, y2) = map_pt(bb.x2, bb.y2);
            let bx = x1.min(x2);
            let by = y1.min(y2);
            let bw = (x2 - x1).abs();
            let bh = (y2 - y1).abs();
            let Some(rect) = Rect::from_xywh(bx, by, bw, bh) else {
                continue;
            };
            let path = PathBuilder::from_rect(rect);
            let mut paint = Paint::default();
            paint.set_color(palette_color(bb.track_idx.unwrap_or(b_idx), 235));
            paint.anti_alias = true;
            let stroke = Stroke {
                width: metrics.bbox_width,
                dash: if bb.is_predicted {
                    StrokeDash::new(vec![4.5, 2.5], 0.0)
                } else {
                    None
                },
                ..Stroke::default()
            };
            pixmap.stroke_path(&path, &paint, &stroke, Transform::identity(), None);
        }
    }

    // Skeleton poses
    if show_poses {
        for (i_idx, inst) in poses.instances.iter().enumerate() {
            let color_idx = inst.track_idx.unwrap_or(i_idx);
            let edge_color = palette_color(color_idx, 224);
            let node_color = palette_color(color_idx, 236);
            let skel = skeletons
                .get(inst.skeleton_idx)
                .or_else(|| skeletons.first());

            if let Some(skel) = skel {
                let dash = if inst.is_predicted {
                    Some(&[3.5f32, 2.0f32][..])
                } else {
                    None
                };
                for edge in &skel.edges {
                    let (a, b) = (edge[0], edge[1]);
                    if a < inst.points.len() && b < inst.points.len() {
                        let (pa, pb) = (&inst.points[a], &inst.points[b]);
                        if pa.visible && pb.visible {
                            let (ax, ay) = map_pt(pa.x, pa.y);
                            let (bx, by) = map_pt(pb.x, pb.y);
                            draw_line(
                                pixmap,
                                ax,
                                ay,
                                bx,
                                by,
                                metrics.edge_width,
                                edge_color,
                                dash,
                            );
                        }
                    }
                }
            }

            let r = if inst.is_predicted {
                metrics.node_radius * 0.88
            } else {
                metrics.node_radius
            };
            let ring = Some((Color::from_rgba8(255, 255, 255, 155), metrics.node_stroke_width));
            for pt in &inst.points {
                if pt.visible {
                    let (cx, cy) = map_pt(pt.x, pt.y);
                    draw_circle(pixmap, cx, cy, r, node_color, ring);
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 1. Explorer Thumbnail Renderer (`IThumbnailProvider`)
// ---------------------------------------------------------------------------

/// Render a Windows File Explorer thumbnail (up to `max_size x max_size`,
/// preserving content aspect ratio) matching macOS `SLEAPQuickLookThumbnail`.
pub fn render_thumbnail(doc: &SlpDocument, max_size: u32) -> Option<Pixmap> {
    let max_dim = max_size.clamp(16, 1024);
    let summary = doc.summary();
    let best_idx = doc.best_frame_index();
    let entry = best_idx.and_then(|i| summary.preview_frames.get(i));
    let poses = entry
        .and_then(|e| e.row_idx)
        .and_then(|r| doc.frame_poses(r).ok());
    let loaded_img = entry
        .filter(|e| e.has_embedded_image || e.has_preview_image)
        .and_then(|e| doc.frame_image(e.video_idx, e.frame_idx).ok().flatten())
        .and_then(|raw| decode_image(&raw));

    let (src_w, src_h, _, _) = compute_content_bounds(loaded_img.as_ref(), poses.as_ref());
    let aspect = (src_w / src_h.max(1.0)).clamp(0.2, 5.0);
    let (w, h) = if aspect >= 1.0 {
        let w = max_dim;
        let h = ((max_dim as f64) / aspect).round().clamp(16.0, max_dim as f64) as u32;
        (w, h)
    } else {
        let h = max_dim;
        let w = ((max_dim as f64) * aspect).round().clamp(16.0, max_dim as f64) as u32;
        (w, h)
    };

    let mut pixmap = Pixmap::new(w, h)?;
    pixmap.fill(Color::from_rgba8(23, 26, 31, 255));

    let dest = Rect::from_xywh(0.0, 0.0, w as f32, h as f32)?;
    let min_side = (w.min(h)) as f32;
    let thumb_max_r = (min_side * 0.011).clamp(2.2, 4.2);
    let thumb_min_r = (min_side * 0.0045).clamp(1.0, 2.0);

    draw_frame_and_overlays(
        &mut pixmap,
        dest,
        loaded_img.as_ref(),
        poses.as_ref(),
        &summary.skeletons,
        true,
        true,
        thumb_min_r,
        thumb_max_r,
    );

    // Subtle bottom-left badge on thumbnails >= 96px
    if min_side >= 96.0 {
        let badge_text = if summary.is_pkg {
            "PKG"
        } else if summary.is_format3 {
            "SLP 3"
        } else {
            "SLP"
        };
        let font_size = (min_side * 0.055).max(9.5);
        let (_, text_h) = fonts().measure(badge_text, font_size, true);
        let pad_y = (font_size * 0.28).max(2.5);
        let pill_h = text_h + pad_y * 2.0;
        let margin = (font_size * 0.65).max(6.0);
        draw_pill_badge(
            &mut pixmap,
            margin,
            (h as f32) - margin - pill_h,
            badge_text,
            font_size,
            true,
            Color::from_rgba8(0, 0, 0, 178),
            Color::WHITE,
            None,
        );
    }

    Some(pixmap)
}

// ---------------------------------------------------------------------------
// 2. Interactive Preview Pane State & Renderer (`IPreviewHandler`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewMode {
    Frame,
    Skeleton,
}

#[derive(Debug, Clone, Copy)]
pub struct PreviewTheme {
    pub is_dark: bool,
    pub window_bg: Color,
    pub header_bg: Color,
    pub sidebar_bg: Color,
    pub card_bg: Color,
    pub border: Color,
    pub text_primary: Color,
    pub text_secondary: Color,
    pub viewport_bg: Color,
    pub button_bg: Color,
    pub button_active_bg: Color,
    pub accent_orange: Color,
    pub accent_blue: Color,
    pub accent_purple: Color,
    pub accent_green: Color,
    pub accent_teal: Color,
}

impl PreviewTheme {
    pub fn dark() -> Self {
        Self {
            is_dark: true,
            window_bg: Color::from_rgba8(24, 26, 31, 255),
            header_bg: Color::from_rgba8(30, 33, 40, 255),
            sidebar_bg: Color::from_rgba8(27, 30, 36, 255),
            card_bg: Color::from_rgba8(37, 41, 50, 255),
            border: Color::from_rgba8(55, 61, 74, 255),
            text_primary: Color::from_rgba8(240, 243, 248, 255),
            text_secondary: Color::from_rgba8(152, 161, 178, 255),
            viewport_bg: Color::from_rgba8(18, 20, 24, 255),
            button_bg: Color::from_rgba8(44, 49, 60, 255),
            button_active_bg: Color::from_rgba8(59, 130, 246, 255),
            accent_orange: Color::from_rgba8(245, 130, 13, 255),
            accent_blue: Color::from_rgba8(74, 148, 255, 255),
            accent_purple: Color::from_rgba8(178, 118, 255, 255),
            accent_green: Color::from_rgba8(52, 205, 110, 255),
            accent_teal: Color::from_rgba8(45, 205, 195, 255),
        }
    }

    pub fn light() -> Self {
        Self {
            is_dark: false,
            window_bg: Color::from_rgba8(245, 246, 249, 255),
            header_bg: Color::from_rgba8(255, 255, 255, 255),
            sidebar_bg: Color::from_rgba8(249, 250, 252, 255),
            card_bg: Color::from_rgba8(237, 240, 245, 255),
            border: Color::from_rgba8(216, 221, 230, 255),
            text_primary: Color::from_rgba8(24, 28, 36, 255),
            text_secondary: Color::from_rgba8(95, 104, 120, 255),
            viewport_bg: Color::from_rgba8(20, 22, 26, 255),
            button_bg: Color::from_rgba8(228, 232, 240, 255),
            button_active_bg: Color::from_rgba8(37, 99, 235, 255),
            accent_orange: Color::from_rgba8(224, 112, 10, 255),
            accent_blue: Color::from_rgba8(37, 99, 235, 255),
            accent_purple: Color::from_rgba8(139, 68, 224, 255),
            accent_green: Color::from_rgba8(22, 158, 76, 255),
            accent_teal: Color::from_rgba8(13, 148, 136, 255),
        }
    }

    /// Derive light or dark theme from a Windows `COLORREF` (`0x00BBGGRR`).
    pub fn from_colorref(colorref: u32) -> Self {
        let r = (colorref & 0xFF) as f32;
        let g = ((colorref >> 8) & 0xFF) as f32;
        let b = ((colorref >> 16) & 0xFF) as f32;
        let lum = 0.299 * r + 0.587 * g + 0.114 * b;
        if lum >= 128.0 {
            Self::light()
        } else {
            Self::dark()
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct HitRect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl HitRect {
    pub fn contains(&self, px: f32, py: f32) -> bool {
        px >= self.x && px <= self.x + self.w && py >= self.y && py <= self.y + self.h
    }
}

#[derive(Debug, Default, Clone)]
pub struct HitMap {
    pub mode_frame: Option<HitRect>,
    pub mode_skeleton: Option<HitRect>,
    pub prev_frame: Option<HitRect>,
    pub next_frame: Option<HitRect>,
    pub scrubber_track: Option<HitRect>,
    pub toggle_poses: Option<HitRect>,
    pub toggle_bboxes: Option<HitRect>,
    pub jump_to_preview: Option<HitRect>,
}

impl HitMap {
    pub fn is_interactive(&self, px: f32, py: f32) -> bool {
        [
            self.mode_frame,
            self.mode_skeleton,
            self.prev_frame,
            self.next_frame,
            self.scrubber_track,
            self.toggle_poses,
            self.toggle_bboxes,
            self.jump_to_preview,
        ]
        .into_iter()
        .flatten()
        .any(|r| r.contains(px, py))
    }
}

pub struct PreviewSession {
    pub doc: SlpDocument,
    pub current_index: usize,
    pub current_poses: Option<FramePoses>,
    pub current_image: Option<LoadedImage>,
    pub show_poses: bool,
    pub show_bboxes: bool,
    pub view_mode: ViewMode,
    pub theme: PreviewTheme,
}

impl PreviewSession {
    pub fn new(doc: SlpDocument, theme: PreviewTheme) -> Self {
        let best = doc.best_frame_index().unwrap_or(0);
        let initial_mode = if doc.summary().preview_frames.is_empty()
            && !doc.summary().skeletons.is_empty()
        {
            ViewMode::Skeleton
        } else {
            ViewMode::Frame
        };
        let mut session = Self {
            doc,
            current_index: best,
            current_poses: None,
            current_image: None,
            show_poses: true,
            show_bboxes: true,
            view_mode: initial_mode,
            theme,
        };
        session.load_current_frame();
        session
    }

    pub fn summary(&self) -> &SlpSummary {
        self.doc.summary()
    }

    pub fn current_entry(&self) -> Option<&PreviewFrameEntry> {
        self.doc.summary().preview_frames.get(self.current_index)
    }

    pub fn first_preview_image_index(&self) -> Option<usize> {
        self.doc
            .summary()
            .preview_frames
            .iter()
            .position(|f| f.has_preview_image)
    }

    pub fn select_frame(&mut self, index: usize) -> bool {
        let len = self.doc.summary().preview_frames.len();
        if len == 0 {
            return false;
        }
        let clamped = index.min(len - 1);
        if clamped == self.current_index && (self.current_poses.is_some() || self.current_image.is_some()) {
            return false;
        }
        self.current_index = clamped;
        self.load_current_frame();
        true
    }

    pub fn step(&mut self, delta: isize) -> bool {
        let len = self.doc.summary().preview_frames.len();
        if len == 0 {
            return false;
        }
        let next = (self.current_index as isize + delta).clamp(0, (len - 1) as isize) as usize;
        self.select_frame(next)
    }

    fn load_current_frame(&mut self) {
        let Some(entry) = self.doc.summary().preview_frames.get(self.current_index).cloned() else {
            self.current_poses = None;
            self.current_image = None;
            return;
        };
        self.current_poses = entry
            .row_idx
            .and_then(|r| self.doc.frame_poses(r).ok());
        self.current_image = if entry.has_embedded_image || entry.has_preview_image {
            self.doc
                .frame_image(entry.video_idx, entry.frame_idx)
                .ok()
                .flatten()
                .and_then(|raw| decode_image(&raw))
        } else {
            None
        };
    }

    /// Process a pointer click at physical pixels `(px, py)` against `hit_map`.
    /// Returns `(changed, started_scrub)`.
    pub fn handle_click(&mut self, px: f32, py: f32, hit_map: &HitMap) -> (bool, bool) {
        if hit_map.mode_frame.is_some_and(|r| r.contains(px, py)) {
            let changed = self.view_mode != ViewMode::Frame;
            self.view_mode = ViewMode::Frame;
            return (changed, false);
        }
        if hit_map.mode_skeleton.is_some_and(|r| r.contains(px, py)) {
            let changed = self.view_mode != ViewMode::Skeleton;
            self.view_mode = ViewMode::Skeleton;
            return (changed, false);
        }
        if hit_map.prev_frame.is_some_and(|r| r.contains(px, py)) {
            return (self.step(-1), false);
        }
        if hit_map.next_frame.is_some_and(|r| r.contains(px, py)) {
            return (self.step(1), false);
        }
        if hit_map.toggle_poses.is_some_and(|r| r.contains(px, py)) {
            self.show_poses = !self.show_poses;
            return (true, false);
        }
        if hit_map.toggle_bboxes.is_some_and(|r| r.contains(px, py)) {
            self.show_bboxes = !self.show_bboxes;
            return (true, false);
        }
        if hit_map.jump_to_preview.is_some_and(|r| r.contains(px, py)) {
            if let Some(idx) = self.first_preview_image_index() {
                return (self.select_frame(idx), false);
            }
        }
        if let Some(track) = hit_map.scrubber_track {
            if track.contains(px, py) {
                let changed = self.scrub_to_x(px, track);
                return (changed, true);
            }
        }
        (false, false)
    }

    pub fn scrub_to_x(&mut self, px: f32, track: HitRect) -> bool {
        let len = self.doc.summary().preview_frames.len();
        if len <= 1 || track.w <= 1.0 {
            return false;
        }
        let frac = ((px - track.x) / track.w).clamp(0.0, 1.0);
        let idx = (frac * (len - 1) as f32).round() as usize;
        self.select_frame(idx)
    }
}

/// Render the full interactive Windows Explorer Preview Pane at physical size
/// `(width_px, height_px)` with `dpi_scale` (1.0 = 96 DPI, 1.5 = 144 DPI, etc.).
pub fn render_preview_pane(
    session: &PreviewSession,
    width_px: u32,
    height_px: u32,
    dpi_scale: f32,
) -> Option<(Pixmap, HitMap)> {
    let w = width_px.clamp(64, 4096);
    let h = height_px.clamp(64, 4096);
    let s = dpi_scale.clamp(0.75, 4.0);
    let wf = w as f32;
    let hf = h as f32;
    let logical_w = wf / s;
    let theme = session.theme;
    let summary = session.summary();

    let mut pixmap = Pixmap::new(w, h)?;
    pixmap.fill(theme.window_bg);
    let mut hits = HitMap::default();

    // 1. Header bar
    let header_h = (48.0 * s).min(hf * 0.28);
    fill_rect(&mut pixmap, 0.0, 0.0, wf, header_h, theme.header_bg);
    fill_rect(&mut pixmap, 0.0, header_h, wf, (1.0 * s).max(1.0), theme.border);
    draw_header(&mut pixmap, session, wf, header_h, s, &mut hits);

    let body_y = header_h + (1.0 * s).max(1.0);
    let body_h = (hf - body_y).max(1.0);

    // 2. Responsive layout: side-by-side when wide (>= 560 dip), stacked when narrow
    let wide = logical_w >= 560.0;
    let div_w = (1.0 * s).max(1.0);

    let (vp_rect, insp_rect) = if wide {
        let sidebar_w = (254.0 * s).min(wf * 0.36).max(200.0 * s);
        let vp_w = (wf - sidebar_w - div_w).max(1.0);
        fill_rect(&mut pixmap, vp_w, body_y, div_w, body_h, theme.border);
        (
            Rect::from_xywh(0.0, body_y, vp_w, body_h)?,
            Rect::from_xywh(vp_w + div_w, body_y, sidebar_w, body_h)?,
        )
    } else if body_h >= 240.0 * s {
        let vp_h = (body_h * 0.56).max(140.0 * s).min(body_h - 90.0 * s);
        let insp_h = (body_h - vp_h - div_w).max(1.0);
        fill_rect(&mut pixmap, 0.0, body_y + vp_h, wf, div_w, theme.border);
        (
            Rect::from_xywh(0.0, body_y, wf, vp_h)?,
            Rect::from_xywh(0.0, body_y + vp_h + div_w, wf, insp_h)?,
        )
    } else {
        // Ultra-compact pane: viewport only
        (
            Rect::from_xywh(0.0, body_y, wf, body_h)?,
            Rect::from_xywh(0.0, hf, 0.0, 0.0).unwrap_or(Rect::from_xywh(0.0, 0.0, 1.0, 1.0)?),
        )
    };

    // 3. Viewport Pane
    draw_viewport(&mut pixmap, session, vp_rect, s, &mut hits);

    // 4. Inspector Panel
    if insp_rect.width() >= 100.0 && insp_rect.height() >= 70.0 {
        fill_rect(
            &mut pixmap,
            insp_rect.x(),
            insp_rect.y(),
            insp_rect.width(),
            insp_rect.height(),
            theme.sidebar_bg,
        );
        draw_inspector(&mut pixmap, summary, theme, insp_rect, s, wide);
    }

    Some((pixmap, hits))
}

fn draw_header(
    pixmap: &mut Pixmap,
    session: &PreviewSession,
    wf: f32,
    header_h: f32,
    s: f32,
    hits: &mut HitMap,
) {
    let theme = session.theme;
    let summary = session.summary();
    let f = fonts();
    let pad = 12.0 * s;

    // Right-aligned controls: [Frame | Skeleton] segmented control + optional badges
    let mut right_x = wf - pad;

    // Segmented mode switch
    let seg_font = 10.5 * s;
    let (fw, fh) = f.measure("Frame", seg_font, true);
    let (sw, _) = f.measure("Skeleton", seg_font, true);
    let seg_pad_x = 9.0 * s;
    let seg_h = (fh + 9.0 * s).min(header_h - 10.0 * s);
    let seg_frame_w = fw + seg_pad_x * 2.0;
    let seg_skel_w = sw + seg_pad_x * 2.0;
    let seg_total_w = seg_frame_w + seg_skel_w + 4.0 * s;
    let seg_y = (header_h - seg_h) * 0.5;

    if wf >= 300.0 * s {
        let seg_x = right_x - seg_total_w;
        fill_rounded_rect(
            pixmap,
            seg_x,
            seg_y,
            seg_total_w,
            seg_h,
            6.0 * s,
            theme.button_bg,
        );
        stroke_rounded_rect(
            pixmap,
            seg_x,
            seg_y,
            seg_total_w,
            seg_h,
            6.0 * s,
            (1.0 * s).max(1.0),
            theme.border,
        );

        let inner_pad = 2.0 * s;
        let inner_h = seg_h - inner_pad * 2.0;
        let fx = seg_x + inner_pad;
        let sx = fx + seg_frame_w;

        if session.view_mode == ViewMode::Frame {
            fill_rounded_rect(
                pixmap,
                fx,
                seg_y + inner_pad,
                seg_frame_w,
                inner_h,
                4.5 * s,
                theme.button_active_bg,
            );
        } else {
            fill_rounded_rect(
                pixmap,
                sx,
                seg_y + inner_pad,
                seg_skel_w,
                inner_h,
                4.5 * s,
                theme.button_active_bg,
            );
        }

        let text_y = seg_y + (seg_h - fh) * 0.5;
        f.draw(
            pixmap,
            "Frame",
            fx + seg_pad_x,
            text_y,
            seg_font,
            true,
            if session.view_mode == ViewMode::Frame {
                Color::WHITE
            } else {
                theme.text_secondary
            },
        );
        f.draw(
            pixmap,
            "Skeleton",
            sx + seg_pad_x,
            text_y,
            seg_font,
            true,
            if session.view_mode == ViewMode::Skeleton {
                Color::WHITE
            } else {
                theme.text_secondary
            },
        );

        hits.mode_frame = Some(HitRect {
            x: fx,
            y: seg_y,
            w: seg_frame_w,
            h: seg_h,
        });
        hits.mode_skeleton = Some(HitRect {
            x: sx,
            y: seg_y,
            w: seg_skel_w,
            h: seg_h,
        });
        right_x = seg_x - 8.0 * s;
    }

    // Format & Storage pills when wide enough
    if wf >= 520.0 * s {
        let badge_font = 10.0 * s;
        let (store_text, store_tint) = if summary.is_pkg {
            ("PKG · Embedded", theme.accent_green)
        } else if summary.has_preview_images {
            ("Linked · Preview", theme.accent_teal)
        } else {
            ("Linked", theme.text_secondary)
        };
        let (stw, sth) = f.measure(store_text, badge_font, true);
        let st_pill_w = stw + (badge_font * 0.62).max(5.0) * 2.0;
        let st_pill_h = sth + (badge_font * 0.28).max(2.5) * 2.0;
        let pill_y = (header_h - st_pill_h) * 0.5;
        draw_pill_badge(
            pixmap,
            right_x - st_pill_w,
            pill_y,
            store_text,
            badge_font,
            true,
            with_alpha(store_tint, 0.16),
            store_tint,
            None,
        );
        right_x -= st_pill_w + 6.0 * s;

        let fmt_text = format!("SLP {:.1}", summary.format_id);
        let fmt_tint = if summary.is_format3 {
            theme.accent_purple
        } else {
            theme.accent_blue
        };
        let (ftw, _) = f.measure(&fmt_text, badge_font, true);
        let fmt_pill_w = ftw + (badge_font * 0.62).max(5.0) * 2.0;
        draw_pill_badge(
            pixmap,
            right_x - fmt_pill_w,
            pill_y,
            &fmt_text,
            badge_font,
            true,
            with_alpha(fmt_tint, 0.16),
            fmt_tint,
            None,
        );
        right_x -= fmt_pill_w + 10.0 * s;
    }

    // Left emblem (SLEAP stylized 3-node orange triangle glyph)
    let icon_size = 20.0 * s;
    let icon_x = pad;
    let icon_y = (header_h - icon_size) * 0.5;
    let icx = icon_x + icon_size * 0.5;
    fill_rounded_rect(
        pixmap,
        icon_x,
        icon_y,
        icon_size,
        icon_size,
        5.0 * s,
        with_alpha(theme.accent_orange, 0.18),
    );
    let p0 = (icx, icon_y + 4.5 * s);
    let p1 = (icon_x + 4.5 * s, icon_y + icon_size - 5.0 * s);
    let p2 = (icon_x + icon_size - 4.5 * s, icon_y + icon_size - 5.0 * s);
    draw_line(
        pixmap,
        p0.0,
        p0.1,
        p1.0,
        p1.1,
        1.4 * s,
        theme.accent_orange,
        None,
    );
    draw_line(
        pixmap,
        p0.0,
        p0.1,
        p2.0,
        p2.1,
        1.4 * s,
        theme.accent_orange,
        None,
    );
    for (nx, ny) in [p0, p1, p2] {
        draw_circle(pixmap, nx, ny, 2.2 * s, theme.accent_orange, None);
    }

    // Title & subtitle
    let text_x = icon_x + icon_size + 9.0 * s;
    let avail_w = (right_x - text_x).max(20.0);
    let title_size = 13.0 * s;
    let sub_size = 10.0 * s;
    let title = f.fit_text(&summary.filename, title_size, true, avail_w, true);
    let subtitle_raw = format!(
        "{} · SLEAP {} · {:.1} ms",
        format_bytes(summary.file_size_bytes),
        summary.sleap_version,
        summary.open_ms
    );
    let subtitle = f.fit_text(&subtitle_raw, sub_size, false, avail_w, false);

    let (_, th) = f.measure(&title, title_size, true);
    let (_, sh) = f.measure(&subtitle, sub_size, false);
    let block_h = th + 2.0 * s + sh;
    let ty = (header_h - block_h) * 0.5;
    f.draw(pixmap, &title, text_x, ty, title_size, true, theme.text_primary);
    f.draw(
        pixmap,
        &subtitle,
        text_x,
        ty + th + 2.0 * s,
        sub_size,
        false,
        theme.text_secondary,
    );
}

fn draw_viewport(
    pixmap: &mut Pixmap,
    session: &PreviewSession,
    vp_rect: Rect,
    s: f32,
    hits: &mut HitMap,
) {
    let theme = session.theme;
    let summary = session.summary();
    let has_controls =
        session.view_mode == ViewMode::Frame && !summary.preview_frames.is_empty();
    let ctrl_h = if has_controls { (44.0 * s).min(vp_rect.height() * 0.30) } else { 0.0 };
    let canvas_h = (vp_rect.height() - ctrl_h).max(1.0);
    let Some(canvas_rect) = Rect::from_xywh(vp_rect.x(), vp_rect.y(), vp_rect.width(), canvas_h)
    else {
        return;
    };

    fill_rect(
        pixmap,
        canvas_rect.x(),
        canvas_rect.y(),
        canvas_rect.width(),
        canvas_rect.height(),
        theme.viewport_bg,
    );

    if session.view_mode == ViewMode::Skeleton {
        draw_skeleton_graph(pixmap, &summary.skeletons, canvas_rect, s);
    } else if summary.preview_frames.is_empty() {
        draw_empty_frames_placeholder(pixmap, summary, canvas_rect, s);
    } else {
        let pad = 10.0 * s;
        if let Some(inner) = Rect::from_xywh(
            canvas_rect.x() + pad,
            canvas_rect.y() + pad,
            (canvas_rect.width() - pad * 2.0).max(8.0),
            (canvas_rect.height() - pad * 2.0).max(8.0),
        ) {
            let min_r = (1.5 * s).clamp(1.2, 3.0);
            let max_r = (3.4 * s).clamp(2.5, 6.0);
            draw_frame_and_overlays(
                pixmap,
                inner,
                session.current_image.as_ref(),
                session.current_poses.as_ref(),
                &summary.skeletons,
                session.show_poses,
                session.show_bboxes,
                min_r,
                max_r,
            );
        }

        // Top floating status pills inside canvas
        let pill_font = 10.0 * s;
        let margin = 9.0 * s;
        let pill_bg = Color::from_rgba8(0, 0, 0, 170);
        let pill_border = Some((Color::from_rgba8(255, 255, 255, 36), (1.0 * s).max(1.0)));

        let mut left_used = 0.0f32;
        if let Some(entry) = session.current_entry() {
            let vid_name = summary
                .videos
                .get(entry.video_idx)
                .map(|v| v.display_name.as_str())
                .unwrap_or("Video");
            let max_tag_w = (canvas_rect.width() * 0.55).max(80.0 * s);
            let raw = format!("{vid_name} · Frame {}", entry.frame_idx);
            let text = fonts().fit_text(&raw, pill_font, false, max_tag_w, true);
            let (pw, _) = draw_pill_badge(
                pixmap,
                canvas_rect.x() + margin,
                canvas_rect.y() + margin,
                &text,
                pill_font,
                false,
                pill_bg,
                Color::from_rgba8(242, 245, 250, 255),
                pill_border,
            );
            left_used = pw + margin * 2.0;
        }

        // Top-right preview / wireframe status pill
        let right_avail = canvas_rect.width() - left_used - margin;
        if right_avail >= 90.0 * s {
            if let Some(loaded) = &session.current_image {
                if loaded.is_preview {
                    let iw = loaded.pixmap.width();
                    let ih = loaded.pixmap.height();
                    let label = if iw != loaded.orig_width || ih != loaded.orig_height {
                        format!("Preview · {iw}x{ih} -> {}x{}", loaded.orig_width, loaded.orig_height)
                    } else {
                        format!("Preview · {iw}x{ih}")
                    };
                    let label = fonts().fit_text(&label, pill_font, false, right_avail, false);
                    let (tw, _) = fonts().measure(&label, pill_font, false);
                    let pw = tw + (pill_font * 0.62).max(5.0) * 2.0;
                    draw_pill_badge(
                        pixmap,
                        canvas_rect.right() - margin - pw,
                        canvas_rect.y() + margin,
                        &label,
                        pill_font,
                        false,
                        pill_bg,
                        theme.accent_teal,
                        pill_border,
                    );
                }
            } else if session.first_preview_image_index().is_some() {
                let label = "Wireframe · Jump to preview";
                let label = fonts().fit_text(label, pill_font, true, right_avail, false);
                let (tw, _) = fonts().measure(&label, pill_font, true);
                let pw = tw + (pill_font * 0.62).max(5.0) * 2.0;
                let px = canvas_rect.right() - margin - pw;
                let py = canvas_rect.y() + margin;
                let (bw, bh) = draw_pill_badge(
                    pixmap,
                    px,
                    py,
                    &label,
                    pill_font,
                    true,
                    Color::from_rgba8(18, 72, 72, 220),
                    Color::from_rgba8(140, 245, 235, 255),
                    Some((theme.accent_teal, (1.0 * s).max(1.0))),
                );
                hits.jump_to_preview = Some(HitRect {
                    x: px,
                    y: py,
                    w: bw,
                    h: bh,
                });
            } else {
                let label = fonts().fit_text("Pose wireframe", pill_font, false, right_avail, false);
                let (tw, _) = fonts().measure(&label, pill_font, false);
                let pw = tw + (pill_font * 0.62).max(5.0) * 2.0;
                draw_pill_badge(
                    pixmap,
                    canvas_rect.right() - margin - pw,
                    canvas_rect.y() + margin,
                    &label,
                    pill_font,
                    false,
                    pill_bg,
                    Color::from_rgba8(180, 188, 200, 255),
                    pill_border,
                );
            }
        }
    }

    // Bottom Scrubber & Overlay Controls Bar
    if has_controls {
        let bar_y = canvas_rect.bottom();
        fill_rect(pixmap, vp_rect.x(), bar_y, vp_rect.width(), ctrl_h, theme.header_bg);
        fill_rect(
            pixmap,
            vp_rect.x(),
            bar_y,
            vp_rect.width(),
            (1.0 * s).max(1.0),
            theme.border,
        );
        draw_scrubber_bar(
            pixmap,
            session,
            Rect::from_xywh(vp_rect.x(), bar_y, vp_rect.width(), ctrl_h).unwrap(),
            s,
            hits,
        );
    }
}

fn draw_scrubber_bar(
    pixmap: &mut Pixmap,
    session: &PreviewSession,
    bar: Rect,
    s: f32,
    hits: &mut HitMap,
) {
    let theme = session.theme;
    let summary = session.summary();
    let f = fonts();
    let pad = 10.0 * s;
    let btn_h = (24.0 * s).min(bar.height() - 10.0 * s);
    let btn_y = bar.y() + (bar.height() - btn_h) * 0.5;
    let mut left_x = bar.x() + pad;
    let mut right_x = bar.right() - pad;

    // Left: [<] [>] buttons + "1 / N" counter
    let btn_w = 24.0 * s;
    let nav_font = 11.0 * s;

    // Prev button
    fill_rounded_rect(pixmap, left_x, btn_y, btn_w, btn_h, 5.0 * s, theme.button_bg);
    stroke_rounded_rect(pixmap, left_x, btn_y, btn_w, btn_h, 5.0 * s, (1.0 * s).max(1.0), theme.border);
    let (aw, ah) = f.measure("<", nav_font, true);
    f.draw(
        pixmap,
        "<",
        left_x + (btn_w - aw) * 0.5,
        btn_y + (btn_h - ah) * 0.5,
        nav_font,
        true,
        if session.current_index > 0 {
            theme.text_primary
        } else {
            with_alpha(theme.text_secondary, 0.45)
        },
    );
    hits.prev_frame = Some(HitRect {
        x: left_x,
        y: btn_y,
        w: btn_w,
        h: btn_h,
    });
    left_x += btn_w + 4.0 * s;

    // Next button
    let total = summary.preview_frames.len();
    fill_rounded_rect(pixmap, left_x, btn_y, btn_w, btn_h, 5.0 * s, theme.button_bg);
    stroke_rounded_rect(pixmap, left_x, btn_y, btn_w, btn_h, 5.0 * s, (1.0 * s).max(1.0), theme.border);
    f.draw(
        pixmap,
        ">",
        left_x + (btn_w - aw) * 0.5,
        btn_y + (btn_h - ah) * 0.5,
        nav_font,
        true,
        if session.current_index + 1 < total {
            theme.text_primary
        } else {
            with_alpha(theme.text_secondary, 0.45)
        },
    );
    hits.next_frame = Some(HitRect {
        x: left_x,
        y: btn_y,
        w: btn_w,
        h: btn_h,
    });
    left_x += btn_w + 8.0 * s;

    let counter = format!("{} / {}", session.current_index + 1, total);
    let cnt_font = 10.5 * s;
    let (cw, ch) = f.measure(&counter, cnt_font, false);
    f.draw(
        pixmap,
        &counter,
        left_x,
        bar.y() + (bar.height() - ch) * 0.5,
        cnt_font,
        false,
        theme.text_secondary,
    );
    left_x += cw + 10.0 * s;

    // Right: [Poses] and optional [BBoxes] toggle pills
    let tog_font = 10.0 * s;
    if bar.width() >= 280.0 * s {
        if summary.counts.bboxes > 0 {
            let (bw, bh) = f.measure("BBoxes", tog_font, true);
            let pw = bw + 14.0 * s;
            let px = right_x - pw;
            let active = session.show_bboxes;
            fill_rounded_rect(
                pixmap,
                px,
                btn_y,
                pw,
                btn_h,
                5.0 * s,
                if active {
                    with_alpha(theme.accent_blue, 0.22)
                } else {
                    theme.button_bg
                },
            );
            stroke_rounded_rect(
                pixmap,
                px,
                btn_y,
                pw,
                btn_h,
                5.0 * s,
                (1.0 * s).max(1.0),
                if active { theme.accent_blue } else { theme.border },
            );
            f.draw(
                pixmap,
                "BBoxes",
                px + 7.0 * s,
                btn_y + (btn_h - bh) * 0.5,
                tog_font,
                true,
                if active { theme.accent_blue } else { theme.text_secondary },
            );
            hits.toggle_bboxes = Some(HitRect {
                x: px,
                y: btn_y,
                w: pw,
                h: btn_h,
            });
            right_x = px - 5.0 * s;
        }

        let (pw_t, ph_t) = f.measure("Poses", tog_font, true);
        let pw = pw_t + 14.0 * s;
        let px = right_x - pw;
        let active = session.show_poses;
        fill_rounded_rect(
            pixmap,
            px,
            btn_y,
            pw,
            btn_h,
            5.0 * s,
            if active {
                with_alpha(theme.accent_orange, 0.22)
            } else {
                theme.button_bg
            },
        );
        stroke_rounded_rect(
            pixmap,
            px,
            btn_y,
            pw,
            btn_h,
            5.0 * s,
            (1.0 * s).max(1.0),
            if active { theme.accent_orange } else { theme.border },
        );
        f.draw(
            pixmap,
            "Poses",
            px + 7.0 * s,
            btn_y + (btn_h - ph_t) * 0.5,
            tog_font,
            true,
            if active { theme.accent_orange } else { theme.text_secondary },
        );
        hits.toggle_poses = Some(HitRect {
            x: px,
            y: btn_y,
            w: pw,
            h: btn_h,
        });
        right_x = px - 10.0 * s;
    }

    // Center: Timeline sparkline + scrubber track
    let track_w = right_x - left_x;
    if track_w >= 48.0 * s {
        let track_h = btn_h;
        let track_y = btn_y;

        // 48-bin density sparkline bars behind track
        let bins = &summary.timeline_bins;
        if !bins.is_empty() {
            let max_bin = bins.iter().copied().max().unwrap_or(0).max(1) as f32;
            let bin_w = track_w / bins.len() as f32;
            let max_bar_h = track_h * 0.65;
            let spark_color = with_alpha(theme.accent_blue, 0.28);
            for (i, &count) in bins.iter().enumerate() {
                if count == 0 {
                    continue;
                }
                let bh = ((count as f32 / max_bin) * max_bar_h).max(2.0 * s);
                let bx = left_x + i as f32 * bin_w;
                let by = track_y + track_h - bh - 2.0 * s;
                fill_rect(pixmap, bx, by, (bin_w - 1.0).max(1.0), bh, spark_color);
            }
        }

        // Track rail
        let rail_h = (4.0 * s).max(3.0);
        let rail_y = track_y + (track_h - rail_h) * 0.5;
        fill_rounded_rect(
            pixmap,
            left_x,
            rail_y,
            track_w,
            rail_h,
            rail_h * 0.5,
            with_alpha(theme.text_secondary, 0.28),
        );

        let frac = if total > 1 {
            session.current_index as f32 / (total - 1) as f32
        } else {
            0.0
        };
        let fill_w = (track_w * frac).max(rail_h);
        fill_rounded_rect(
            pixmap,
            left_x,
            rail_y,
            fill_w,
            rail_h,
            rail_h * 0.5,
            theme.accent_orange,
        );

        // Thumb handle
        let thumb_x = left_x + track_w * frac;
        let thumb_y = rail_y + rail_h * 0.5;
        draw_circle(
            pixmap,
            thumb_x,
            thumb_y,
            6.0 * s,
            theme.accent_orange,
            Some((Color::WHITE, 1.5 * s)),
        );

        hits.scrubber_track = Some(HitRect {
            x: left_x,
            y: track_y,
            w: track_w,
            h: track_h,
        });
    }
}

fn draw_skeleton_graph(
    pixmap: &mut Pixmap,
    skeletons: &[SkeletonInfo],
    canvas: Rect,
    s: f32,
) {
    let f = fonts();
    let Some(skel) = skeletons.first() else {
        let msg = "No skeleton defined";
        let sz = 12.0 * s;
        let (tw, th) = f.measure(msg, sz, false);
        f.draw(
            pixmap,
            msg,
            canvas.x() + (canvas.width() - tw) * 0.5,
            canvas.y() + (canvas.height() - th) * 0.5,
            sz,
            false,
            Color::from_rgba8(152, 161, 178, 255),
        );
        return;
    };

    let n = skel.nodes.len();
    if n == 0 {
        return;
    }

    // Subtle grid
    draw_wireframe_grid(pixmap, canvas, (1.0 * s).max(1.0));

    // Title pill
    let title = format!("{} · {} nodes · {} edges", skel.name, n, skel.edges.len());
    draw_pill_badge(
        pixmap,
        canvas.x() + 10.0 * s,
        canvas.y() + 10.0 * s,
        &title,
        10.5 * s,
        true,
        Color::from_rgba8(0, 0, 0, 170),
        Color::from_rgba8(240, 243, 248, 255),
        Some((Color::from_rgba8(255, 255, 255, 36), (1.0 * s).max(1.0))),
    );

    let cx = canvas.x() + canvas.width() * 0.5;
    let cy = canvas.y() + canvas.height() * 0.53;
    let radius = (canvas.width().min(canvas.height()) * 0.32).max(24.0 * s);

    let mut positions = Vec::with_capacity(n);
    for i in 0..n {
        let angle = -std::f32::consts::FRAC_PI_2 + TAU * (i as f32) / (n as f32);
        positions.push((cx + radius * angle.cos(), cy + radius * angle.sin(), angle));
    }

    // Symmetries (dashed violet)
    for sym in &skel.symmetries {
        let (a, b) = (sym[0], sym[1]);
        if a < n && b < n {
            draw_line(
                pixmap,
                positions[a].0,
                positions[a].1,
                positions[b].0,
                positions[b].1,
                1.2 * s,
                Color::from_rgba8(178, 118, 255, 130),
                Some(&[4.0 * s, 3.0 * s]),
            );
        }
    }

    // Directed skeleton edges
    for edge in &skel.edges {
        let (a, b) = (edge[0], edge[1]);
        if a < n && b < n {
            draw_line(
                pixmap,
                positions[a].0,
                positions[a].1,
                positions[b].0,
                positions[b].1,
                2.0 * s,
                Color::from_rgba8(74, 148, 255, 220),
                None,
            );
        }
    }

    // Nodes + labels
    let node_r = (5.0 * s).clamp(3.0, 7.5);
    let label_size = (10.0 * s).clamp(8.5, 13.0);
    for (i, name) in skel.nodes.iter().enumerate() {
        let (nx, ny, angle) = positions[i];
        let col = palette_color(i, 245);
        draw_circle(
            pixmap,
            nx,
            ny,
            node_r,
            col,
            Some((Color::WHITE, 1.3 * s)),
        );

        let label = f.fit_text(name, label_size, false, 95.0 * s, false);
        let (lw, lh) = f.measure(&label, label_size, false);
        let lx = nx + (node_r + 6.0 * s) * angle.cos()
            - if angle.cos() < -0.2 {
                lw
            } else if angle.cos().abs() <= 0.2 {
                lw * 0.5
            } else {
                0.0
            };
        let ly = ny + (node_r + 6.0 * s) * angle.sin() - lh * 0.5;
        f.draw(
            pixmap,
            &label,
            lx,
            ly,
            label_size,
            false,
            Color::from_rgba8(230, 235, 245, 255),
        );
    }
}

fn draw_empty_frames_placeholder(
    pixmap: &mut Pixmap,
    summary: &SlpSummary,
    canvas: Rect,
    s: f32,
) {
    draw_wireframe_grid(pixmap, canvas, (1.0 * s).max(1.0));
    let f = fonts();
    let t_sz = 13.0 * s;
    let s_sz = 10.5 * s;
    let title = "No labeled frames";
    let sub = format!(
        "{} video(s) · {} skeleton(s)",
        summary.counts.videos,
        summary.skeletons.len()
    );
    let (tw, th) = f.measure(title, t_sz, true);
    let (sw, sh) = f.measure(&sub, s_sz, false);
    let cy = canvas.y() + (canvas.height() - (th + 6.0 * s + sh)) * 0.5;
    f.draw(
        pixmap,
        title,
        canvas.x() + (canvas.width() - tw) * 0.5,
        cy,
        t_sz,
        true,
        Color::from_rgba8(220, 226, 236, 255),
    );
    f.draw(
        pixmap,
        &sub,
        canvas.x() + (canvas.width() - sw) * 0.5,
        cy + th + 6.0 * s,
        s_sz,
        false,
        Color::from_rgba8(145, 154, 170, 255),
    );
}

fn draw_inspector(
    pixmap: &mut Pixmap,
    summary: &SlpSummary,
    theme: PreviewTheme,
    rect: Rect,
    s: f32,
    wide: bool,
) {
    let f = fonts();
    let pad = 12.0 * s;
    let x0 = rect.x() + pad;
    let avail_w = (rect.width() - pad * 2.0).max(40.0);
    let mut y = rect.y() + pad;
    let max_y = rect.bottom() - pad;

    // Stat cards grid: 2 columns in sidebar, 4 columns in stacked wide-ish bottom panel
    let c = &summary.counts;
    let cards: [(&str, String, Option<String>); 4] = [
        (
            "LABELED FRAMES",
            format_count(c.labeled_frames),
            if c.negative_frames > 0 {
                Some(format!("{} neg", c.negative_frames))
            } else {
                None
            },
        ),
        (
            "INSTANCES",
            format_count(c.instances),
            if c.user_instances > 0 || c.predicted_instances > 0 {
                Some(format!("{}u / {}p", c.user_instances, c.predicted_instances))
            } else {
                None
            },
        ),
        (
            "VIDEOS",
            format_count(c.videos),
            if c.embedded_videos > 0 {
                Some(format!("{} emb", c.embedded_videos))
            } else if summary.has_preview_images {
                Some(format!("{} prev", summary.preview_image_count))
            } else {
                Some("linked".into())
            },
        ),
        (
            "TRACKS",
            format_count(c.tracks),
            if !summary.skeletons.is_empty() {
                Some(format!("{} nodes", summary.skeletons[0].nodes.len()))
            } else {
                None
            },
        ),
    ];

    let cols = if !wide && avail_w >= 440.0 * s { 4 } else { 2 };
    let gap = 7.0 * s;
    let card_w = (avail_w - gap * (cols as f32 - 1.0)) / cols as f32;
    let card_h = 48.0 * s;

    for (idx, (label, val, sub)) in cards.iter().enumerate() {
        let col = idx % cols;
        let row = idx / cols;
        let cx = x0 + col as f32 * (card_w + gap);
        let cy = y + row as f32 * (card_h + gap);
        if cy + card_h > max_y {
            break;
        }
        fill_rounded_rect(pixmap, cx, cy, card_w, card_h, 6.0 * s, theme.card_bg);
        stroke_rounded_rect(
            pixmap,
            cx,
            cy,
            card_w,
            card_h,
            6.0 * s,
            (1.0 * s).max(1.0),
            theme.border,
        );

        let lx = cx + 8.0 * s;
        let lbl_sz = 8.2 * s;
        let val_sz = 14.5 * s;
        let sub_sz = 9.0 * s;
        let lbl_fit = f.fit_text(label, lbl_sz, true, card_w - 14.0 * s, false);
        f.draw(pixmap, &lbl_fit, lx, cy + 6.0 * s, lbl_sz, true, theme.text_secondary);
        let vw = f.draw(pixmap, val, lx, cy + 19.0 * s, val_sz, true, theme.text_primary);
        if let Some(sub_txt) = sub {
            let rem = card_w - 16.0 * s - vw - 4.0 * s;
            if rem >= 26.0 * s {
                let sfit = f.fit_text(sub_txt, sub_sz, false, rem, false);
                f.draw(
                    pixmap,
                    &sfit,
                    lx + vw + 5.0 * s,
                    cy + 24.0 * s,
                    sub_sz,
                    false,
                    theme.text_secondary,
                );
            }
        }
    }

    let num_rows = cards.len().div_ceil(cols);
    y += num_rows as f32 * (card_h + gap) + 6.0 * s;

    // Extra SLP 3.0 annotation chips (if any present)
    let mut extras: Vec<String> = Vec::new();
    if c.bboxes > 0 {
        extras.push(format!("{} BBoxes", c.bboxes));
    }
    if c.masks > 0 {
        extras.push(format!("{} Masks", c.masks));
    }
    if c.rois > 0 {
        extras.push(format!("{} ROIs", c.rois));
    }
    if c.label_images > 0 {
        extras.push(format!("{} LabelImgs", c.label_images));
    }
    if c.identities > 0 {
        extras.push(format!("{} IDs", c.identities));
    }
    if c.suggestions > 0 {
        extras.push(format!("{} Sugg", c.suggestions));
    }
    if !extras.is_empty() && y + 22.0 * s <= max_y {
        let mut ex = x0;
        let mut row_h = 0.0f32;
        let chip_sz = 9.2 * s;
        for tag in &extras {
            let (tw, th) = f.measure(tag, chip_sz, true);
            let pw = tw + (chip_sz * 0.62).max(5.0) * 2.0;
            let ph = th + (chip_sz * 0.28).max(2.5) * 2.0;
            if ex + pw > x0 + avail_w && ex > x0 {
                ex = x0;
                y += row_h + 4.0 * s;
                if y + ph > max_y {
                    break;
                }
            }
            let (bw, bh) = draw_pill_badge(
                pixmap,
                ex,
                y,
                tag,
                chip_sz,
                true,
                with_alpha(theme.accent_purple, 0.16),
                theme.accent_purple,
                None,
            );
            ex += bw + 4.0 * s;
            row_h = row_h.max(bh);
        }
        y += row_h + 10.0 * s;
    }

    // Skeleton section
    if let Some(skel) = summary.skeletons.first() {
        if y + 34.0 * s <= max_y {
            let sec_sz = 9.0 * s;
            let hdr = format!(
                "SKELETON · {} ({} nodes, {} edges)",
                skel.name,
                skel.nodes.len(),
                skel.edges.len()
            );
            let hdr_fit = f.fit_text(&hdr, sec_sz, true, avail_w, false);
            f.draw(pixmap, &hdr_fit, x0, y, sec_sz, true, theme.text_secondary);
            y += 15.0 * s;

            let mut nx = x0;
            let mut row_h = 0.0f32;
            let chip_sz = 9.2 * s;
            let max_chips = if wide { 12 } else { 8 };
            for (i, node) in skel.nodes.iter().take(max_chips).enumerate() {
                let chip_text = f.fit_text(node, chip_sz, false, avail_w * 0.48, false);
                let (tw, th) = f.measure(&chip_text, chip_sz, false);
                let pw = tw + (chip_sz * 0.62).max(5.0) * 2.0;
                let ph = th + (chip_sz * 0.28).max(2.5) * 2.0;
                if nx + pw > x0 + avail_w && nx > x0 {
                    nx = x0;
                    y += row_h + 4.0 * s;
                    if y + ph > max_y {
                        break;
                    }
                }
                let col = palette_color(i, 255);
                let (bw, bh) = draw_pill_badge(
                    pixmap,
                    nx,
                    y,
                    &chip_text,
                    chip_sz,
                    false,
                    with_alpha(col, if theme.is_dark { 0.18 } else { 0.14 }),
                    if theme.is_dark {
                        Color::from_rgba8(232, 237, 245, 255)
                    } else {
                        theme.text_primary
                    },
                    Some((with_alpha(col, 0.45), (1.0 * s).max(1.0))),
                );
                nx += bw + 4.0 * s;
                row_h = row_h.max(bh);
            }
            if skel.nodes.len() > max_chips && y + row_h <= max_y {
                let more = format!("+{}", skel.nodes.len() - max_chips);
                let (tw, _) = f.measure(&more, chip_sz, false);
                if nx + tw + 12.0 * s <= x0 + avail_w {
                    draw_pill_badge(
                        pixmap,
                        nx,
                        y,
                        &more,
                        chip_sz,
                        false,
                        theme.card_bg,
                        theme.text_secondary,
                        None,
                    );
                }
            }
            y += row_h + 12.0 * s;
        }
    }

    // Videos section
    if !summary.videos.is_empty() && y + 34.0 * s <= max_y {
        let sec_sz = 9.0 * s;
        f.draw(
            pixmap,
            &format!("VIDEOS ({})", summary.videos.len()),
            x0,
            y,
            sec_sz,
            true,
            theme.text_secondary,
        );
        y += 15.0 * s;

        let name_sz = 10.2 * s;
        let meta_sz = 9.0 * s;
        for vid in summary.videos.iter().take(4) {
            if y + 28.0 * s > max_y {
                break;
            }
            let vname = f.fit_text(&vid.display_name, name_sz, true, avail_w, true);
            f.draw(pixmap, &vname, x0, y, name_sz, true, theme.text_primary);
            y += 13.0 * s;

            let mut parts: Vec<String> = Vec::new();
            if let (Some(vw), Some(vh)) = (vid.width, vid.height) {
                parts.push(format!("{vw}x{vh}"));
            }
            if let Some(fc) = vid.frame_count {
                parts.push(format!("{fc} frames"));
            }
            if vid.embedded {
                parts.push(format!("Embedded ({})", vid.embedded_frame_count));
            }
            if let Some(fps) = vid.fps {
                if fps > 0.0 {
                    parts.push(format!("{fps:.1} fps"));
                }
            }
            let meta = f.fit_text(&parts.join(" · "), meta_sz, false, avail_w, false);
            f.draw(pixmap, &meta, x0, y, meta_sz, false, theme.text_secondary);
            y += 15.0 * s;
        }
    }

    // Provenance section (if room remains)
    if !summary.provenance_summary.is_empty() && y + 32.0 * s <= max_y {
        y += 4.0 * s;
        let sec_sz = 9.0 * s;
        f.draw(pixmap, "PROVENANCE", x0, y, sec_sz, true, theme.text_secondary);
        y += 14.0 * s;
        let row_sz = 9.2 * s;
        for (k, v) in summary.provenance_summary.iter().take(4) {
            if y + 14.0 * s > max_y {
                break;
            }
            let line = f.fit_text(&format!("{k}: {v}"), row_sz, false, avail_w, true);
            f.draw(pixmap, &line, x0, y, row_sz, false, theme.text_secondary);
            y += 13.0 * s;
        }
    }
}

fn with_alpha(c: Color, alpha: f32) -> Color {
    Color::from_rgba(c.red(), c.green(), c.blue(), alpha.clamp(0.0, 1.0)).unwrap_or(c)
}

fn format_bytes(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = KB * 1024.0;
    const GB: f64 = MB * 1024.0;
    let b = bytes as f64;
    if b >= GB {
        format!("{:.2} GB", b / GB)
    } else if b >= MB {
        format!("{:.1} MB", b / MB)
    } else if b >= KB {
        format!("{:.1} KB", b / KB)
    } else {
        format!("{bytes} B")
    }
}

fn format_count(n: usize) -> String {
    if n >= 1_000_000 {
        format!("{:.1}M", n as f64 / 1_000_000.0)
    } else if n >= 10_000 {
        format!("{:.1}k", n as f64 / 1_000.0)
    } else {
        n.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use slp_ql_core::{Hdf5Error, Hdf5Result, Storage, StorageBuffer};
    use std::path::PathBuf;
    use std::sync::Arc;

    struct VecStorage(Arc<[u8]>);

    impl Storage for VecStorage {
        fn len(&self) -> u64 {
            self.0.len() as u64
        }

        fn read_range(&self, offset: u64, len: usize) -> Hdf5Result<StorageBuffer> {
            let start = usize::try_from(offset).map_err(|_| Hdf5Error::OffsetOutOfBounds(offset))?;
            StorageBuffer::from_shared(Arc::clone(&self.0), start, len)
        }
    }

    fn fixture_path(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../tests/fixtures")
            .join(name)
    }

    #[test]
    fn open_from_storage_and_render_embedded_pkg() {
        let path = fixture_path("embedded_source.pkg.slp");
        let bytes = std::fs::read(&path).expect("read embedded_source.pkg.slp");
        let storage = Arc::new(VecStorage(Arc::from(bytes)));
        let doc = SlpDocument::open_from_storage(storage, r"C:\data\embedded_source.pkg.slp")
            .expect("open_from_storage");
        assert_eq!(doc.summary().filename, "embedded_source.pkg.slp");
        assert!(doc.summary().is_pkg);

        let thumb = render_thumbnail(&doc, 256).expect("render thumbnail");
        assert!(thumb.width() <= 256 && thumb.height() <= 256);
        assert!(thumb.width() >= 16 && thumb.height() >= 16);

        let bgra = pixmap_to_bgra(&thumb);
        assert_eq!(bgra.len(), (thumb.width() * thumb.height() * 4) as usize);

        // Test interactive preview pane (wide dark + narrow light + skeleton toggle)
        let mut session = PreviewSession::new(doc, PreviewTheme::dark());
        let (pane_wide, hits) =
            render_preview_pane(&session, 900, 560, 1.5).expect("render wide dark pane");
        assert_eq!((pane_wide.width(), pane_wide.height()), (900, 560));
        assert!(hits.mode_frame.is_some());
        assert!(hits.mode_skeleton.is_some());

        // Click Skeleton mode pill
        let sk_rect = hits.mode_skeleton.unwrap();
        let (changed, scrubbing) =
            session.handle_click(sk_rect.x + 2.0, sk_rect.y + 2.0, &hits);
        assert!(changed);
        assert!(!scrubbing);
        assert_eq!(session.view_mode, ViewMode::Skeleton);

        // Render narrow light mode in Skeleton view
        session.theme = PreviewTheme::light();
        let (pane_narrow, _) =
            render_preview_pane(&session, 380, 680, 1.0).expect("render narrow light pane");
        assert_eq!((pane_narrow.width(), pane_narrow.height()), (380, 680));
    }

    #[test]
    fn open_from_storage_and_render_format3_linked() {
        let path = fixture_path("format3_unlabeled.slp");
        let bytes = std::fs::read(&path).expect("read format3_unlabeled.slp");
        let storage = Arc::new(VecStorage(Arc::from(bytes)));
        let doc = SlpDocument::open_from_storage(storage, "format3_unlabeled.slp")
            .expect("open format3_unlabeled.slp");
        assert!(doc.summary().is_format3);
        let thumb = render_thumbnail(&doc, 256).expect("render format3 thumbnail");
        assert!(thumb.width() <= 256 && thumb.height() <= 256);

        let mut session = PreviewSession::new(doc, PreviewTheme::from_colorref(0x00FFFFFF));
        assert!(!session.theme.is_dark);
        let (pane, hits) =
            render_preview_pane(&session, 800, 500, 1.0).expect("render format3 pane");
        assert_eq!((pane.width(), pane.height()), (800, 500));

        if let Some(tog) = hits.toggle_poses {
            let (changed, _) = session.handle_click(tog.x + 2.0, tog.y + 2.0, &hits);
            assert!(changed);
            assert!(!session.show_poses);
        }
    }
}
