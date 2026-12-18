//! A quick look at a `.slp` file for the file browser's preview pane: what is
//! in it (videos, skeletons, counts) and one frame's image and poses.
//!
//! Reads through `slp-ql-core`, the reader behind the Explorer / Finder
//! previews: it indexes the file with a few small reads and slices out one
//! frame, so a multi-gigabyte package is never read whole. Nothing here opens
//! the file in the app; it only describes it.
//!
//! Trust model: the same as `read_range` and `file_browser`. The WebView can
//! already read any file the user can.

use base64::Engine;
use serde::Serialize;
use slp_ql_core::reader::SlpDocument;
use slp_ql_core::types::{FramePoses, SlpSummary};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

/// Raw frames larger than this are not sent (an unencoded 4K frame is tens of
/// megabytes of base64). The preview then shows the poses on a blank frame.
const MAX_RAW_IMAGE_BYTES: usize = 24 * 1024 * 1024;

/// The file opened last, kept so stepping through its frames does not index it
/// again each time. Dropped as soon as another file (or a changed one) is asked for.
struct Opened {
    path: String,
    modified: Option<SystemTime>,
    len: u64,
    doc: Arc<SlpDocument>,
}

static LAST: Mutex<Option<Opened>> = Mutex::new(None);

fn open_cached(path: &str) -> Result<Arc<SlpDocument>, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("Couldn't read {path}: {e}"))?;
    let modified = meta.modified().ok();
    let len = meta.len();
    if let Ok(guard) = LAST.lock() {
        if let Some(o) = guard.as_ref() {
            if o.path == path && o.modified == modified && o.len == len {
                return Ok(o.doc.clone());
            }
        }
    }
    let doc = Arc::new(SlpDocument::open(Path::new(path))?);
    if let Ok(mut guard) = LAST.lock() {
        *guard = Some(Opened { path: path.to_string(), modified, len, doc: doc.clone() });
    }
    Ok(doc)
}

/// What the preview pane first shows for a file.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlpPreview {
    summary: SlpSummary,
    /// Index into `summary.preview_frames` of the frame to show first.
    best_frame: Option<usize>,
}

/// One frame's picture, as the page can draw it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameImage {
    /// `"encoded"`: `data` is a PNG or JPEG file. `"raw"`: `data` is
    /// `width * height * channels` bytes, rows top to bottom.
    kind: &'static str,
    /// Base64.
    data: String,
    width: i32,
    height: i32,
    channels: i32,
    is_bgr: bool,
    /// The video's own frame size, when the picture is a reduced preview.
    orig_width: i32,
    orig_height: i32,
    is_preview: bool,
}

/// One frame: its poses (when it is a labeled frame) and its picture (when the
/// file holds one).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlpFrame {
    poses: Option<FramePoses>,
    image: Option<FrameImage>,
}

pub fn slp_preview_impl(path: &str) -> Result<SlpPreview, String> {
    let doc = open_cached(path)?;
    Ok(SlpPreview { summary: doc.summary().clone(), best_frame: doc.best_frame_index() })
}

pub fn slp_preview_frame_impl(path: &str, index: usize) -> Result<SlpFrame, String> {
    let doc = open_cached(path)?;
    let entry = doc
        .summary()
        .preview_frames
        .get(index)
        .cloned()
        .ok_or_else(|| format!("No frame {index} to preview"))?;
    let poses = match entry.row_idx {
        Some(row) => Some(doc.frame_poses(row)?),
        None => None,
    };
    // A picture that can't be read is not an error: the poses still show.
    let image = doc
        .frame_image(entry.video_idx, entry.frame_idx)
        .ok()
        .flatten()
        .filter(|img| img.kind == 0 || img.bytes.len() <= MAX_RAW_IMAGE_BYTES)
        .map(|img| FrameImage {
            kind: if img.kind == 0 { "encoded" } else { "raw" },
            data: base64::engine::general_purpose::STANDARD.encode(&img.bytes),
            width: img.width,
            height: img.height,
            channels: img.channels,
            is_bgr: img.is_bgr,
            orig_width: img.orig_width,
            orig_height: img.orig_height,
            is_preview: img.is_preview,
        });
    Ok(SlpFrame { poses, image })
}

/// What is in the `.slp` file at `path` (see [`SlpPreview`]).
#[tauri::command]
pub async fn slp_preview(path: String) -> Result<SlpPreview, String> {
    tauri::async_runtime::spawn_blocking(move || slp_preview_impl(&path))
        .await
        .map_err(|e| format!("slp_preview: {e}"))?
}

/// The picture and poses of preview frame `index` of the `.slp` file at `path`.
#[tauri::command]
pub async fn slp_preview_frame(path: String, index: usize) -> Result<SlpFrame, String> {
    tauri::async_runtime::spawn_blocking(move || slp_preview_frame_impl(&path, index))
        .await
        .map_err(|e| format!("slp_preview_frame: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(name: &str) -> String {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("tests")
            .join("fixtures")
            .join(name)
            .to_string_lossy()
            .into_owned()
    }

    #[test]
    fn describes_a_labels_file_and_one_of_its_frames() {
        let preview = slp_preview_impl(&fixture("centered_pair.slp")).unwrap();
        assert_eq!(preview.summary.videos.len(), 1);
        assert!(preview.summary.counts.labeled_frames > 0);
        assert!(!preview.summary.skeletons.is_empty());
        let best = preview.best_frame.expect("a frame to show");
        let frame = slp_preview_frame_impl(&fixture("centered_pair.slp"), best).unwrap();
        let poses = frame.poses.expect("poses of a labeled frame");
        assert!(!poses.instances.is_empty());
        // The video is not in the file, so there is no picture to send.
        assert!(frame.image.is_none());
    }

    #[test]
    fn sends_the_picture_of_an_embedded_frame() {
        let path = fixture("embedded_source.pkg.slp");
        let preview = slp_preview_impl(&path).unwrap();
        let best = preview.best_frame.expect("a frame to show");
        let frame = slp_preview_frame_impl(&path, best).unwrap();
        let image = frame.image.expect("an embedded picture");
        assert!(!image.data.is_empty());
        assert!(image.kind == "encoded" || image.kind == "raw");
    }

    #[test]
    fn says_so_for_a_file_that_is_not_one_and_a_frame_that_is_not_there() {
        assert!(slp_preview_impl(&fixture("skeleton.json")).is_err());
        assert!(slp_preview_impl(&fixture("nope.slp")).is_err());
        assert!(slp_preview_frame_impl(&fixture("centered_pair.slp"), 9_999_999).is_err());
    }
}
