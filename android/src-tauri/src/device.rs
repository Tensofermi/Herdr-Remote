//! Native Android credentials. None of the secret readers is a Tauri command.
//! Keep the Kotlin store names and methods stable in release builds via @Keep.

use jni::{
    errors::{Error, Result as JniResult},
    objects::{JByteArray, JClass, JObject, JString, JValue},
    JNIEnv, JavaVM,
};
use zeroize::Zeroizing;

const SSH: &str = "com.example.claudedeck.DirectKeyStore";
const SPEECH: &str = "com.example.claudedeck.SpeechKeyStore";
const UNAVAILABLE: &str = "无法访问 Android 密钥库，请解锁手机并检查应用数据";

pub(super) fn with_store<T>(
    class_name: &str,
    operation: impl for<'a> FnOnce(&mut JNIEnv<'a>, JObject<'a>) -> JniResult<T>,
) -> Result<T, String> {
    let context = ndk_context::android_context();
    // SAFETY: Tauri's Android runtime installs the process VM and keeps a global
    // reference to the Application (not the transient Activity) for its lifetime.
    let vm = unsafe { JavaVM::from_raw(context.vm().cast()) }.map_err(|_| UNAVAILABLE)?;
    let mut env = vm.attach_current_thread().map_err(|_| UNAVAILABLE)?;
    let result = env.with_local_frame(24, |env| {
        let raw = env.get_raw();
        // SAFETY: Only wrap a fresh, frame-local reference as an owned JObject.
        // The global reference belongs to the runtime and is never released here.
        let app = unsafe {
            let local = (**raw)
                .NewLocalRef
                .ok_or(Error::JNIEnvMethodNotFound("NewLocalRef"))?;
            JObject::from_raw(local(raw, context.context().cast()))
        };
        if app.is_null() {
            return Err(Error::NullPtr("Android application context"));
        }
        // JNI FindClass on Rust worker threads sees only the boot class path.
        let loader = env
            .call_method(&app, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
            .l()?;
        let name = env.new_string(class_name)?;
        let class = env
            .call_method(
                loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[JValue::Object(&name)],
            )?
            .l()?;
        let store = env.new_object(
            JClass::from(class),
            "(Landroid/content/Context;)V",
            &[JValue::Object(&app)],
        )?;
        operation(env, store)
    });
    result.map_err(|_| {
        // Do not leak Java exceptions through IPC or poison a reusable worker.
        let _ = env.exception_clear();
        UNAVAILABLE.to_owned()
    })
}

fn take_secret(env: &mut JNIEnv<'_>, array: JByteArray<'_>) -> JniResult<String> {
    let bytes = Zeroizing::new(env.convert_byte_array(&array)?);
    env.set_byte_array_region(&array, 0, &vec![0; bytes.len()])?;
    let text = std::str::from_utf8(&bytes).map_err(|_| Error::JavaException)?;
    Ok(text.to_owned())
}

pub(crate) fn credential() -> Result<herdr_core::DeviceSecret, String> {
    with_store(SSH, |env, object| {
        let array = JByteArray::from(env.call_method(object, "readForLogin", "()[B", &[])?.l()?);
        if array.is_null() {
            return Ok(Err("[DEVICE_LOCKED] 请解锁手机后使用设备密钥".to_owned()));
        }
        Ok(Ok(Zeroizing::new(take_secret(env, array)?)))
    })?
}

pub(crate) fn generate(old_public: Option<String>) -> Result<String, String> {
    let comment: String = with_store(SSH, |env, store| {
        let value = JString::from(
            env.call_method(store, "keyComment", "()Ljava/lang/String;", &[])?
                .l()?,
        );
        let text = env.get_string(&value)?;
        Ok(text.into())
    })?;
    let (private, public) = herdr_core::keygen(&comment)?;
    let status: String = with_store(SSH, |env, store| {
        let old = env.new_string(old_public.as_deref().unwrap_or_default())?;
        let new = env.new_string(&public)?;
        // Kotlin clears its byte array on every return path, including errors.
        let bytes = env.byte_array_from_slice(private.as_bytes())?;
        let value = JString::from(
            env.call_method(
                store,
                "storeGenerated",
                "(Ljava/lang/String;[BLjava/lang/String;)Ljava/lang/String;",
                &[
                    JValue::Object(&old),
                    JValue::Object(&bytes),
                    JValue::Object(&new),
                ],
            )?
            .l()?,
        );
        let text = env.get_string(&value)?;
        Ok(text.into())
    })?;
    if !status.is_empty() {
        return Err(status);
    }
    Ok(public)
}

pub(crate) fn read_speech_key() -> Result<Option<String>, String> {
    with_store(SPEECH, |env, object| {
        let array = JByteArray::from(env.call_method(object, "read", "()[B", &[])?.l()?);
        if array.is_null() {
            return Ok(None);
        }
        take_secret(env, array).map(Some)
    })
}

pub(crate) fn write_speech_key(api_key: String) -> Result<(), String> {
    let api_key = Zeroizing::new(api_key);
    with_store(SPEECH, |env, store| {
        let bytes = env.byte_array_from_slice(api_key.as_bytes())?;
        env.call_method(store, "write", "([B)V", &[JValue::Object(&bytes)])?
            .v()
    })
}

pub(crate) fn clear_speech_key() -> Result<(), String> {
    with_store(SPEECH, |env, store| {
        env.call_method(store, "clear", "()V", &[])?.v()
    })
}
