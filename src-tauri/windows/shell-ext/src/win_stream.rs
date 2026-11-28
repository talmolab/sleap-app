//! Random-access `slp_ql_core::Storage` adapter over a Windows COM `IStream`
//! (provided via `IInitializeWithStream`), with a small aligned page cache so
//! HDF5's fine-grained metadata reads avoid repeated cross-process COM RPCs.

use std::collections::VecDeque;
use std::ffi::c_void;
use std::io;
use std::sync::{Arc, Mutex};

use slp_ql_core::{Hdf5Error, Hdf5Result, Storage, StorageBuffer};
use windows::Win32::System::Com::{
    CoTaskMemFree, IStream, STATFLAG_DEFAULT, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET,
};

const PAGE_SIZE: usize = 64 * 1024;
const MAX_CACHED_PAGES: usize = 16; // 1 MB max cache per open handle

/// Wrapper allowing `IStream` inside `Arc<dyn Storage>`.
///
/// SAFETY: All `IThumbnailProvider` and `IPreviewHandler` operations execute
/// synchronously on the owning COM STA thread; the `Mutex` additionally ensures
/// exclusive serialized access to the stream cursor.
struct SendIStream(IStream);
unsafe impl Send for SendIStream {}
unsafe impl Sync for SendIStream {}

struct StreamInner {
    stream: SendIStream,
    /// Small FIFO/LRU cache of 64 KB aligned blocks (`(page_index, Arc<[u8]>)`).
    pages: VecDeque<(u64, Arc<[u8]>)>,
}

pub struct ComStreamStorage {
    inner: Mutex<StreamInner>,
    len: u64,
    display_name: String,
}

impl ComStreamStorage {
    pub fn new(stream: &IStream) -> Result<Self, String> {
        let mut stat = STATSTG::default();
        let got_default = unsafe { stream.Stat(&mut stat, STATFLAG_DEFAULT) }.is_ok();
        if !got_default {
            unsafe {
                stream
                    .Stat(&mut stat, STATFLAG_NONAME)
                    .map_err(|e| format!("IStream::Stat failed: {e}"))?;
            }
        }
        let len = stat.cbSize;
        let display_name = if got_default && !stat.pwcsName.is_null() {
            let name = unsafe { stat.pwcsName.to_string().unwrap_or_default() };
            unsafe {
                CoTaskMemFree(Some(stat.pwcsName.0 as *const c_void));
            }
            name
        } else {
            String::new()
        };

        Ok(Self {
            inner: Mutex::new(StreamInner {
                stream: SendIStream(stream.clone()),
                pages: VecDeque::with_capacity(MAX_CACHED_PAGES),
            }),
            len,
            display_name,
        })
    }

    pub fn display_name(&self) -> &str {
        &self.display_name
    }

    fn read_raw(stream: &IStream, offset: u64, len: usize) -> io::Result<Vec<u8>> {
        let mut new_pos = 0u64;
        unsafe {
            stream
                .Seek(offset as i64, STREAM_SEEK_SET, Some(&mut new_pos))
                .map_err(|e| io::Error::other(format!("IStream::Seek failed: {e}")))?;
        }

        let mut buf = vec![0u8; len];
        let mut done = 0usize;
        while done < len {
            let chunk = (len - done).min(u32::MAX as usize) as u32;
            let mut read = 0u32;
            let hr = unsafe {
                stream.Read(
                    buf.as_mut_ptr().add(done) as *mut c_void,
                    chunk,
                    Some(&mut read),
                )
            };
            if hr.is_err() {
                return Err(io::Error::other(format!(
                    "IStream::Read failed: 0x{:08x}",
                    hr.0 as u32
                )));
            }
            if read == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Unexpected EOF reading COM IStream",
                ));
            }
            done += read as usize;
        }
        Ok(buf)
    }

    fn fetch_page(&self, inner: &mut StreamInner, page_idx: u64) -> Hdf5Result<Arc<[u8]>> {
        if let Some(pos) = inner.pages.iter().position(|(idx, _)| *idx == page_idx) {
            let entry = inner.pages.remove(pos).unwrap();
            let data = Arc::clone(&entry.1);
            inner.pages.push_back(entry);
            return Ok(data);
        }

        let page_offset = page_idx * (PAGE_SIZE as u64);
        let to_read = (self.len.saturating_sub(page_offset) as usize).min(PAGE_SIZE);
        let raw = Self::read_raw(&inner.stream.0, page_offset, to_read)?;
        let arc: Arc<[u8]> = Arc::from(raw);
        if inner.pages.len() >= MAX_CACHED_PAGES {
            inner.pages.pop_front();
        }
        inner.pages.push_back((page_idx, Arc::clone(&arc)));
        Ok(arc)
    }
}

impl Storage for ComStreamStorage {
    fn len(&self) -> u64 {
        self.len
    }

    fn read_range(&self, offset: u64, len: usize) -> Hdf5Result<StorageBuffer> {
        if len == 0 {
            return Ok(StorageBuffer::from_vec(Vec::new()));
        }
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

        let mut inner = self
            .inner
            .lock()
            .map_err(|_| io::Error::other("IStream mutex poisoned"))?;

        // Serve small/medium reads (<= 64 KB) through the aligned page cache.
        if len <= PAGE_SIZE {
            let first_page = offset / (PAGE_SIZE as u64);
            let last_page = (end - 1) / (PAGE_SIZE as u64);
            if first_page == last_page {
                let page = self.fetch_page(&mut inner, first_page)?;
                let start = (offset % (PAGE_SIZE as u64)) as usize;
                return StorageBuffer::from_shared(page, start, len);
            } else {
                // Spans two adjacent pages
                let p0 = self.fetch_page(&mut inner, first_page)?;
                let p1 = self.fetch_page(&mut inner, last_page)?;
                let start0 = (offset % (PAGE_SIZE as u64)) as usize;
                let mut out = Vec::with_capacity(len);
                out.extend_from_slice(&p0[start0..]);
                let rem = len - out.len();
                out.extend_from_slice(&p1[..rem]);
                return Ok(StorageBuffer::from_vec(out));
            }
        }

        // Large reads (e.g., full embedded PNG/JPEG frame) read directly.
        let raw = Self::read_raw(&inner.stream.0, offset, len)?;
        Ok(StorageBuffer::from_vec(raw))
    }
}
