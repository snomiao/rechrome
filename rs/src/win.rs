//! What the binary asks Windows itself, where std has no answer: what kind
//! of handle stdout and stderr are, the host name as bun gives it, and the
//! real path of a directory as libuv's realpath gives it.

use std::ffi::c_void;
use std::path::{Path, PathBuf};

type Handle = *mut c_void;

#[repr(C)]
struct IoStatusBlock {
    status: usize,
    information: usize,
}

#[link(name = "kernel32")]
extern "system" {
    fn GetStdHandle(which: u32) -> Handle;
    fn GetFileType(handle: Handle) -> u32;
}

#[link(name = "ntdll")]
extern "system" {
    fn NtQueryInformationFile(handle: Handle, io: *mut IoStatusBlock, info: *mut c_void, length: u32, class: u32) -> i32;
}

#[link(name = "ws2_32")]
extern "system" {
    fn WSAStartup(version: u16, data: *mut c_void) -> i32;
    fn GetHostNameW(name: *mut u16, length: i32) -> i32;
}

const STD_OUTPUT_HANDLE: u32 = -11i32 as u32;
const STD_ERROR_HANDLE: u32 = -12i32 as u32;
const FILE_TYPE_DISK: u32 = 1;
const FILE_TYPE_PIPE: u32 = 3;
const FILE_ACCESS_INFORMATION: u32 = 8;
const FILE_MODE_INFORMATION: u32 = 16;
const FILE_PIPE_INFORMATION: u32 = 23;
const FILE_WRITE_DATA: u32 = 0x2;
const FILE_APPEND_DATA: u32 = 0x4;
const FILE_SYNCHRONOUS_IO_ALERT: u32 = 0x10;
const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x20;
const FILE_PIPE_COMPLETE_OPERATION: u32 = 1;

/// `NtQueryInformationFile` for a value of `N` 32-bit words.
fn query<const N: usize>(handle: Handle, class: u32) -> Option<[u32; N]> {
    let mut io = IoStatusBlock { status: 0, information: 0 };
    let mut out = [0u32; N];
    // SAFETY: `out` is writable for the length given; `io` is a valid block.
    let status = unsafe { NtQueryInformationFile(handle, &mut io, out.as_mut_ptr().cast(), (N * 4) as u32, class) };
    (status >= 0).then_some(out)
}

/// Whether stdout (`err` false) or stderr is a stream the binary writes as
/// bun does: a pipe or a regular file, opened for writing, for synchronous
/// I/O, and (a pipe) one that waits for its reader. Anything else (no
/// handle, the console, NUL or another device, a handle opened for reading
/// only, one opened for overlapped I/O, which Rust's writes cannot wait on,
/// a pipe in PIPE_NOWAIT mode) goes back to the JavaScript before anything
/// runs.
pub fn plain_output(err: bool) -> bool {
    // SAFETY: GetStdHandle only reads the process's standard handles.
    let handle = unsafe { GetStdHandle(if err { STD_ERROR_HANDLE } else { STD_OUTPUT_HANDLE }) };
    if handle.is_null() || handle as isize == -1 {
        return false;
    }
    // SAFETY: a handle the process holds.
    let kind = unsafe { GetFileType(handle) };
    if kind != FILE_TYPE_DISK && kind != FILE_TYPE_PIPE {
        return false;
    }
    let Some([access]) = query::<1>(handle, FILE_ACCESS_INFORMATION) else { return false };
    if access & (FILE_WRITE_DATA | FILE_APPEND_DATA) == 0 {
        return false;
    }
    let Some([mode]) = query::<1>(handle, FILE_MODE_INFORMATION) else { return false };
    if mode & (FILE_SYNCHRONOUS_IO_ALERT | FILE_SYNCHRONOUS_IO_NONALERT) == 0 {
        return false;
    }
    if kind == FILE_TYPE_PIPE {
        // { ReadMode, CompletionMode }; a pipe end that may not be asked
        // counts as the default, which waits.
        if let Some([_, completion]) = query::<2>(handle, FILE_PIPE_INFORMATION) {
            if completion == FILE_PIPE_COMPLETE_OPERATION {
                return false;
            }
        }
    }
    true
}

/// `os.hostname()` as bun gives it on Windows (GetHostNameW, with Winsock
/// started); None where that fails (bun says "unknown") or the name is not
/// valid UTF-16.
pub fn hostname() -> Option<String> {
    let mut data = [0u64; 64];
    // SAFETY: `data` is larger than WSADATA; starting Winsock again is counted, not repeated.
    unsafe { WSAStartup(0x0202, data.as_mut_ptr().cast()) };
    let mut name = [0u16; 130];
    // SAFETY: the buffer holds 129 code units and a NUL.
    if unsafe { GetHostNameW(name.as_mut_ptr(), 129) } != 0 {
        return None;
    }
    let end = name.iter().position(|&u| u == 0)?;
    String::from_utf16(&name[..end]).ok()
}

/// `fs.realpathSync(path)` under bun on Windows, which is libuv's
/// uv_fs_realpath: GetFinalPathNameByHandleW (as std's canonicalize), with
/// `\\?\` taken off and `\\?\UNC\` made `\\`. `None` where it fails
/// (realpathSafe then keeps the path as it was given) or the answer is not
/// Unicode.
pub fn realpath(path: &str) -> Option<Result<String, ()>> {
    let real: PathBuf = std::fs::canonicalize(Path::new(path)).ok()?;
    let Some(text) = real.to_str() else { return Some(Err(())) };
    if let Some(rest) = text.strip_prefix("\\\\?\\UNC\\") {
        return Some(Ok(format!("\\\\{rest}")));
    }
    match text.strip_prefix("\\\\?\\") {
        Some(rest) => Some(Ok(rest.to_string())),
        // libuv fails on any other answer.
        None => None,
    }
}

/// Whether bun's spawn takes `path` for a program that is there
/// (exists_os_path with file_only): something that is not a directory; a
/// symbolic link or junction where its target opens; any other reparse
/// point as it is.
pub fn program_there(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    let Ok(meta) = std::fs::symlink_metadata(path) else { return false };
    let attributes = meta.file_attributes();
    if attributes & 0x10 != 0 {
        return false;
    }
    if attributes & 0x400 != 0 && meta.file_type().is_symlink() {
        return std::fs::metadata(path).is_ok();
    }
    true
}

/// Whether an open file is one on a disk (not a device such as NUL or
/// CON, nor a pipe).
pub fn is_disk(file: &std::fs::File) -> bool {
    use std::os::windows::io::AsRawHandle;
    // SAFETY: a handle the file holds open.
    unsafe { GetFileType(file.as_raw_handle().cast()) == FILE_TYPE_DISK }
}
