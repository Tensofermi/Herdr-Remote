//! macOS login Keychain, generic password item. Adding a duplicate is atomic
//! and never changes the data or access controls on an existing item.
use super::{Secret, ACCOUNT, IDENTITY, INVALID, UNAVAILABLE};
use std::{
    ffi::{c_char, c_void},
    ptr,
};

const NOT_FOUND: i32 = -25300;
const DUPLICATE: i32 = -25299;

#[link(name = "Security", kind = "framework")]
extern "C" {
    fn SecKeychainFindGenericPassword(
        keychain_or_array: *const c_void,
        service_len: u32,
        service: *const c_char,
        account_len: u32,
        account: *const c_char,
        password_len: *mut u32,
        password: *mut *mut c_void,
        item: *mut *mut c_void,
    ) -> i32;
    fn SecKeychainAddGenericPassword(
        keychain: *const c_void,
        service_len: u32,
        service: *const c_char,
        account_len: u32,
        account: *const c_char,
        password_len: u32,
        password: *const c_void,
        item: *mut *mut c_void,
    ) -> i32;
    fn SecKeychainItemFreeContent(attributes: *mut c_void, data: *mut c_void) -> i32;
    fn SecKeychainItemModifyAttributesAndData(
        item: *mut c_void,
        attributes: *const c_void,
        len: u32,
        data: *const c_void,
    ) -> i32;
    fn SecKeychainItemDelete(item: *mut c_void) -> i32;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(item: *const c_void);
}

pub(super) fn read() -> Result<Option<Secret>, String> {
    read_named(IDENTITY)
}

fn read_named(identity: &str) -> Result<Option<Secret>, String> {
    let mut size = 0;
    let mut data = ptr::null_mut();
    // SAFETY: null selects the default search list. Strings have explicit byte
    // lengths. Keychain owns the returned buffer until the matching free below.
    unsafe {
        match SecKeychainFindGenericPassword(
            ptr::null(),
            identity.len() as u32,
            identity.as_ptr().cast(),
            ACCOUNT.len() as u32,
            ACCOUNT.as_ptr().cast(),
            &mut size,
            &mut data,
            ptr::null_mut(),
        ) {
            NOT_FOUND => return Ok(None),
            0 if !data.is_null() => {}
            _ => return Err(UNAVAILABLE.into()),
        }
        let result = if size == 0 || size as u64 > super::MAX_SIZE {
            Err(INVALID.into())
        } else {
            let bytes = std::slice::from_raw_parts(data.cast::<u8>(), size as usize);
            std::str::from_utf8(bytes)
                .map(|s| Some(Secret::new(s.to_owned())))
                .map_err(|_| INVALID.to_owned())
        };
        SecKeychainItemFreeContent(ptr::null_mut(), data);
        result
    }
}

pub(super) fn add_if_absent(private: &str) -> Result<(), String> {
    add(IDENTITY, private)
}

fn add(identity: &str, private: &str) -> Result<(), String> {
    // SAFETY: null selects the default Keychain. Inputs live through the call.
    let status = unsafe {
        SecKeychainAddGenericPassword(
            ptr::null(),
            identity.len() as u32,
            identity.as_ptr().cast(),
            ACCOUNT.len() as u32,
            ACCOUNT.as_ptr().cast(),
            private.len() as u32,
            private.as_ptr().cast(),
            ptr::null_mut(),
        )
    };
    match status {
        0 => Ok(()),
        DUPLICATE if identity == IDENTITY => Ok(()),
        _ => Err("无法将本机密钥保存到 macOS 钥匙串".into()),
    }
}

pub(crate) fn read_speech_key() -> Result<Option<String>, String> {
    read_named(super::SPEECH).map(|key| key.map(|mut k| std::mem::take(&mut *k)))
}

pub(crate) fn write_speech_key(key: String) -> Result<(), String> {
    change_speech_key(Some(Secret::new(key)))
}

pub(crate) fn clear_speech_key() -> Result<(), String> {
    change_speech_key(None)
}

fn change_speech_key(value: Option<Secret>) -> Result<(), String> {
    let mut item = ptr::null_mut();
    // SAFETY: request only an item reference. It is released exactly once
    // after updating the speech service. Never delete on a failed replacement.
    unsafe {
        match SecKeychainFindGenericPassword(
            ptr::null(),
            super::SPEECH.len() as u32,
            super::SPEECH.as_ptr().cast(),
            ACCOUNT.len() as u32,
            ACCOUNT.as_ptr().cast(),
            ptr::null_mut(),
            ptr::null_mut(),
            &mut item,
        ) {
            NOT_FOUND => return value.map_or(Ok(()), |key| add(super::SPEECH, &key)),
            0 if !item.is_null() => {}
            _ => return Err(UNAVAILABLE.into()),
        }
        let status = match value {
            Some(key) => SecKeychainItemModifyAttributesAndData(
                item,
                ptr::null(),
                key.len() as u32,
                key.as_ptr().cast(),
            ),
            None => SecKeychainItemDelete(item),
        };
        CFRelease(item);
        if status == 0 {
            Ok(())
        } else {
            Err(UNAVAILABLE.into())
        }
    }
}
