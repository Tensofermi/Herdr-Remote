//! Called only with the app-private APK already verified by the native updater.
use jni::objects::{JString, JValue};
use std::path::Path;

pub(crate) fn install(path: &Path) -> Result<&'static str, String> {
    let path = path.to_str().ok_or("更新安装包路径无效，请重新下载")?;
    let status: String = crate::device::with_store(
        "com.example.claudedeck.UpdateInstaller",
        |env, installer| {
            let path = env.new_string(path)?;
            let value = JString::from(
                env.call_method(
                    installer,
                    "install",
                    "(Ljava/lang/String;)Ljava/lang/String;",
                    &[JValue::Object(&path)],
                )?
                .l()?,
            );
            let text = env.get_string(&value)?;
            Ok(text.into())
        },
    )
    .map_err(|_| "无法启动 Android 安装程序，请返回应用重试")?;
    match status.as_str() {
        "permission" => Ok("permission"),
        "installer" => Ok("installer"),
        _ => Err(status),
    }
}
