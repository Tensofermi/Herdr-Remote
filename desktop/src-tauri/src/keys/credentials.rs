//! Current user's Windows Credential Manager. The local-machine persistence
//! flag keeps the key available across sign-ins without roaming it.
use super::{Secret, ACCOUNT, IDENTITY, INVALID, UNAVAILABLE};
use std::ptr;
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, GetLastError, ERROR_NOT_FOUND, HANDLE, WAIT_ABANDONED, WAIT_OBJECT_0,
    },
    Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_MAX_CREDENTIAL_BLOB_SIZE,
        CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    },
    System::Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject},
};
use zeroize::Zeroize;

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain([0]).collect()
}

pub(super) fn read() -> Result<Option<Secret>, String> {
    read_named(IDENTITY)
}

fn read_named(identity: &str) -> Result<Option<Secret>, String> {
    let target = wide(identity);
    let mut raw = ptr::null_mut();
    // SAFETY: the name is NUL-terminated. A successful CredReadW returns one
    // allocation (including the byte blob) owned here until CredFree.
    unsafe {
        if CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut raw) == 0 {
            return if GetLastError() == ERROR_NOT_FOUND {
                Ok(None)
            } else {
                Err(UNAVAILABLE.into())
            };
        }
        let credential = raw.as_ref().ok_or(INVALID)?;
        let size = credential.CredentialBlobSize;
        let result = if credential.CredentialBlob.is_null()
            || size == 0
            || size > CRED_MAX_CREDENTIAL_BLOB_SIZE
        {
            Err(INVALID.into())
        } else {
            let bytes = std::slice::from_raw_parts_mut(credential.CredentialBlob, size as usize);
            let key = std::str::from_utf8(bytes)
                .map(|s| Some(Secret::new(s.to_owned())))
                .map_err(|_| INVALID.to_owned());
            bytes.zeroize();
            key
        };
        CredFree(raw.cast());
        result
    }
}

// CredWriteW can replace a credential. Serialize the final existence check
// and write, including concurrent launches of the portable and installed EXEs.
struct WriteLock(HANDLE);

impl WriteLock {
    fn acquire() -> Result<Self, String> {
        let name = wide(&format!("Global\\{IDENTITY}.create"));
        // SAFETY: no security attributes, NUL-terminated name, non-owning open.
        unsafe {
            let handle = CreateMutexW(ptr::null(), 0, name.as_ptr());
            if handle.is_null() {
                return Err(UNAVAILABLE.into());
            }
            match WaitForSingleObject(handle, 5000) {
                WAIT_OBJECT_0 | WAIT_ABANDONED => Ok(Self(handle)),
                _ => {
                    CloseHandle(handle);
                    Err("系统凭据库繁忙，请稍后重试".into())
                }
            }
        }
    }
}

impl Drop for WriteLock {
    fn drop(&mut self) {
        // SAFETY: acquired synchronously above on this same worker thread.
        unsafe {
            ReleaseMutex(self.0);
            CloseHandle(self.0);
        }
    }
}

pub(super) fn add_if_absent(private: &str) -> Result<(), String> {
    let _lock = WriteLock::acquire()?;
    if read()?.is_some() {
        return Ok(());
    }
    write_named(IDENTITY, private)
}

fn write_named(identity: &str, private: &str) -> Result<(), String> {
    if private.len() > CRED_MAX_CREDENTIAL_BLOB_SIZE as usize {
        return Err(INVALID.into());
    }
    let mut target = wide(identity);
    let mut account = wide(ACCOUNT);
    let credential = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: target.as_mut_ptr(),
        UserName: account.as_mut_ptr(),
        CredentialBlobSize: private.len() as u32,
        CredentialBlob: private.as_ptr().cast_mut(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        ..Default::default()
    };
    // SAFETY: all buffers are in scope and CredWriteW only reads its input.
    if unsafe { CredWriteW(&credential, 0) } == 0 {
        Err("无法将本机密钥保存到 Windows 凭据管理器".into())
    } else {
        Ok(())
    }
}

pub(crate) fn read_speech_key() -> Result<Option<String>, String> {
    read_named(super::SPEECH).map(|key| key.map(|mut k| std::mem::take(&mut *k)))
}

pub(crate) fn write_speech_key(key: String) -> Result<(), String> {
    write_named(super::SPEECH, &Secret::new(key))
}

pub(crate) fn clear_speech_key() -> Result<(), String> {
    let name = wide(super::SPEECH);
    // SAFETY: NUL terminated name of the speech credential, never the SSH identity.
    unsafe {
        if CredDeleteW(name.as_ptr(), CRED_TYPE_GENERIC, 0) != 0
            || GetLastError() == ERROR_NOT_FOUND
        {
            Ok(())
        } else {
            Err(UNAVAILABLE.into())
        }
    }
}
