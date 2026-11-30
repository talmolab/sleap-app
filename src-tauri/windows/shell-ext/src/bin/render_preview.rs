//! Cross-platform CLI helper to render a Windows Explorer Thumbnail PNG and
//! Preview Pane PNG (dark/light, wide/narrow) from any `.slp` file using the
//! exact same pure-Rust `Storage` + `render` code shipped inside `slp_shell_ext.dll`.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use slp_ql_core::reader::SlpDocument;
use slp_ql_core::{Hdf5Error, Hdf5Result, Storage, StorageBuffer};
use slp_shell_ext::render::{
    render_preview_pane, render_thumbnail, PreviewSession, PreviewTheme, ViewMode,
};

/// Simulates a Windows `IStream` (seek + read behind a Mutex) so we test
/// `SlpDocument::open_from_storage` end-to-end on macOS/Linux too.
struct FileStreamStorage {
    file: Mutex<File>,
    len: u64,
}

impl Storage for FileStreamStorage {
    fn len(&self) -> u64 {
        self.len
    }

    fn read_range(&self, offset: u64, len: usize) -> Hdf5Result<StorageBuffer> {
        let end = offset
            .checked_add(len as u64)
            .ok_or(Hdf5Error::OffsetOutOfBounds(offset))?;
        if end > self.len {
            return Err(Hdf5Error::UnexpectedEof {
                offset,
                needed: len as u64,
                available: self.len.saturating_sub(offset),
            });
        }
        let mut f = self.file.lock().unwrap();
        f.seek(SeekFrom::Start(offset))?;
        let mut buf = vec![0u8; len];
        f.read_exact(&mut buf)?;
        Ok(StorageBuffer::from_vec(buf))
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 3 {
        eprintln!(
            "Usage: slp-win-render <input.slp> <out-dir> [--light] [--narrow] [--skeleton]"
        );
        std::process::exit(2);
    }

    let input = PathBuf::from(&args[1]);
    let out_dir = PathBuf::from(&args[2]);
    let light = args.iter().any(|a| a == "--light");
    let narrow = args.iter().any(|a| a == "--narrow");
    let skeleton = args.iter().any(|a| a == "--skeleton");

    std::fs::create_dir_all(&out_dir).expect("create out dir");

    let file = File::open(&input).expect("open input .slp");
    let len = file.metadata().expect("stat input .slp").len();
    let storage = Arc::new(FileStreamStorage {
        file: Mutex::new(file),
        len,
    });

    let doc = SlpDocument::open_from_storage(storage, &input.to_string_lossy())
        .expect("open_from_storage");
    let stem = input
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "preview".into());

    println!(
        "Opened {} ({:.1} ms, format {:.1}, pkg={}, preview_imgs={}, frames={})",
        doc.summary().filename,
        doc.summary().open_ms,
        doc.summary().format_id,
        doc.summary().is_pkg,
        doc.summary().preview_image_count,
        doc.summary().counts.labeled_frames
    );

    if let Some(thumb) = render_thumbnail(&doc, 512) {
        let path = out_dir.join(format!("{stem}_thumb.png"));
        thumb.save_png(&path).expect("save thumb png");
        println!("Wrote {} ({}x{})", path.display(), thumb.width(), thumb.height());
    }

    let theme = if light {
        PreviewTheme::light()
    } else {
        PreviewTheme::dark()
    };
    let mut session = PreviewSession::new(doc, theme);
    if skeleton {
        session.view_mode = ViewMode::Skeleton;
    }

    let (pw, ph, suffix) = if narrow {
        (420, 760, "narrow")
    } else {
        (920, 560, "wide")
    };
    if let Some((pane, _hits)) = render_preview_pane(&session, pw, ph, 1.0) {
        let path = out_dir.join(format!(
            "{stem}_pane_{suffix}_{}.png",
            if light { "light" } else { "dark" }
        ));
        pane.save_png(&path).expect("save pane png");
        println!("Wrote {} ({}x{})", path.display(), pane.width(), pane.height());
    }
}
