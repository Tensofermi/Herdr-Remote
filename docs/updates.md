# 发布应用更新

三端使用同一份 `Herdr-Remote-update.json`。从本仓库最新正式版下载它，先用内置 Ed25519 公钥验证原始载荷，再比较三段数字版本，按当前系统下载固定文件。安装前校验 SHA-256。客户端不会从清单读取其他下载地址，也不会向 GitHub 发送 SSH 资料、聊天或语音凭据。

## 发布步骤

1. 检查应用版本、构建提交与正式版号一致。把最终的正式签名 Android ARM64 APK、Windows x64 安装程序和 macOS 通用 PKG 放在同一个发布目录，沿用工作流生成的发布文件名。Android CI 临时签名包不能用于升级。
2. 若已启用[隔离的 Linux 签发服务](#linux-签发)，在服务中使用下方的签发和验签命令。沿用 Windows 流程时，在保管发布密钥的 Windows 用户下运行 `node tools/release-update.mjs sign <发布目录>`。该命令生成并回验清单。先完成所有平台签名，签署清单后不要再修改安装包。
3. 运行 `node tools/release-update.mjs verify <发布目录>`。验证只用公钥。将生成的 JSON 与三份安装包一同上传到同一个 GitHub Release 草稿，另附手动安装用的 DMG、便携 ZIP 和 SHA-256 校验表。核对远端文件摘要后再设为最新正式版。
4. 用最新下载地址回读清单和安装包，比对摘要。在旧版设备上确认可升级，新版设备上确认提示已是最新。

## 签名身份

仓库只包含 `core/native/update_key.txt` 中的更新公钥。原 Windows 端的发布私钥使用当前用户 DPAPI 保护，保存在该用户本地应用数据目录的 `Herdr-Remote-Release/updates-v1.dpapi`。保护好发布账号和恢复材料，单独复制密文不能保证换机后可用。不要提交密钥或将密钥传入工作流。

`init` 仅用于建立全新发行渠道，现有发布不需要重复初始化。更换验签公钥会影响旧客户端，需要通过旧密钥签署过渡版本或让用户重新手动安装。清单签名和操作系统的发布者认证相互独立。Windows 未做发行者签名，macOS 使用本地应用签名且未公证，系统可能限制安装。

## Linux 签发

原 Windows 签发流程继续使用 `sign`。如果发布人已把同一套签名身份迁移至隔离的 Linux 签发服务，可用 `sign-systemd`。Linux 入口需要 [systemd 服务凭据](https://systemd.io/CREDENTIALS/)，只从服务的 `CREDENTIALS_DIRECTORY` 读取指定文件，不提供交互式回退。签发服务应使用独立账号和固定、已审核的脚本。构建任务、普通登录用户和 GitHub Actions 都不需要读取发布密钥。

| 服务凭据 | 内容 |
| --- | --- |
| `android-keystore` | 原 Android 签名库 |
| `android-store-pass` | [apksigner](https://developer.android.com/tools/apksigner) 需要的签名库口令，单行 |
| `android-key-pass` | 使用独立密钥口令时提供，单行 |
| `herdr-update.pk8` | 与现有应用公钥匹配的 Ed25519 密钥，PKCS#8 DER 格式 |

在受控服务中通过 `LoadCredentialEncrypted=` 等机制提供凭据。按步骤限制服务可见的密钥。凭据内容不得写进命令行、环境变量、日志或代码仓库。Windows DPAPI 密文不能直接用作 Linux 端的 PKCS#8 凭据。正式切换前保留独立备份，并在候选包上核对原证书、原客户端公钥和安装包摘要。

下列命令分别在对应服务中执行。沿用上面的正式文件名与签发顺序。签发目录应独立、私有，已有的签名输出不会被 Linux 签发命令覆盖。

```sh
node android/scripts/release-apk.mjs sign-systemd "$CI_APK" --previous "$PREVIOUS_APK" --alias "$KEY_ALIAS" --out "$FINAL_APK"
node android/scripts/release-apk.mjs verify "$FINAL_APK" --previous "$PREVIOUS_APK"
node tools/release-update.mjs sign-systemd "$RELEASE_DIR"
node tools/release-update.mjs verify "$RELEASE_DIR"
```

可在 Linux 上运行 `node --test android/tests/release-apk.test.mjs tools/release-update.test.mjs`。这些测试只使用临时测试身份和模拟工具。
