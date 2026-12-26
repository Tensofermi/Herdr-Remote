# <img src="desktop/src/mark.svg" width="36" height="36" alt=""> Herdr Remote

Herdr Remote 让你在电脑和手机上接着使用同一个 Herdr 会话。在电脑上用 Codex、Claude Code 或 AGY 开始任务，出门后用手机打开同一面板，就能查看进度、回答提问或直接操作终端。

每台设备通过 SSH 独立连接你的 Linux 服务器。会话、进程和助手历史留在服务器上。草稿、未上传附件、设备私钥及界面偏好留在各自的设备上。普通 SSH 终端也能接入同一个 Herdr 默认会话。

| 客户端 | 当前版本 | 入口 |
| --- | --- | --- |
| Windows x64 · Herdr Remote | 0.6.2 | [登录、传文件与预览](docs/desktop.md) · [Windows 构建](.github/workflows/desktop.yml) |
| macOS 13.3+ · Apple 芯片和 Intel | 0.6.2 | [安装与使用](docs/desktop.md) · [通用 DMG 构建](.github/workflows/macos.yml) |
| Android ARM64 · Herdr Remote | 0.6.2 | [安装与使用](docs/android.md) · [手机构建](.github/workflows/android-herdr.yml) |

[从源码构建](#打包与升级) · [跨设备验收清单](docs/verification.md#实机验收矩阵) · [功能需求](https://github.com/Tensofermi/Herdr-Remote/issues)

## 第一次连接

1. **先验证服务器。** 用已有的 SSH 登录方式进入目标 Linux 账号，运行 `herdr`，确认可以进入默认会话。应用需要 SSH 允许 PTY 和命令执行。对话、历史和会话管理还依赖 Python 3、Bash、可读的 `/proc` 和相应的助手环境。只操作 Herdr 终端时无需安装全部助手。详见[环境与验证清单](docs/verification.md)。
2. **保存服务器。** 填写 IP 或域名、SSH 端口（默认 22）和用户名，点「保存服务器」。Herdr 路径留空时先找 `$HOME/.local/bin/herdr`，再查非交互式 SSH 环境的 `PATH`。也可在「Herdr 安装路径」指定可执行文件，如 `/opt/tools/bin/herdr`。升级后若没有服务器配置，请手动添加，已有设备密钥可以继续使用。
3. **核对主机。** 点「获取主机指纹」。通过服务器管理控制台或管理员独立取得 SSH 主机公钥的 SHA-256 指纹，逐字比对后点「已核对，信任此主机」。例如使用系统默认的 Ed25519 主机公钥时，在控制台运行 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256`。其他算法或自定义配置应核对相应的公钥文件。
4. **授权设备。** Android 点「生成手机密钥」。Windows 和 Mac 可用已获授权的本机 SSH 密钥，或点「生成设备密钥」。新增设备时点「复制公钥」，按下方[公钥授权步骤](#设备与登录权限)添加到目标账号。**设备公钥指纹**用来辨认这台手机或电脑，和第 3 步的**服务器主机指纹**用途不同。
5. 点「测试连接」，看到「SSH 登录成功，已找到 Herdr」后再连接。测试仅验证主机、登录和可执行文件，进入默认会话、读取历史和发送消息需在连接后验证。

多台服务器可用「添加」「编辑」「删除」管理，断开后从「选择服务器」切换。本机按主机和端口记住指纹，同一地址和端口的不同用户共用这条信任记录。指纹变化会阻止登录。确认管理员确实更换了主机密钥后，点「重新核验」，独立核对新指纹，再点「已独立核验，替换指纹」。删除本机连接不会停止远端任务或撤销授权。

### 助手工作目录

断开连接后，选择服务器并点「编辑 → Herdr 安装路径与助手目录」。留空时 Codex、Claude Code、AGY 分别使用 `~/Codex`、`~/Claude`、`~/Gemini`。各设备独立保存设置，多端应填相同目录。

例如项目位于 `~/研究 A`，可只改 Codex 的工作目录。填写已存在的 Linux 目录，使用 `~/` 或 `/` 开头，路径分段可含字母、数字、中文、内部空格、点、下划线和短横线。不能使用符号链接、`..` 或命令。历史列表、新建和恢复会话使用同一配置。若服务器的 `cx`、`cc` 或 `gm` 函数会切换目录，请确认目标一致。客户端不会创建目录或修改启动脚本。

### 计划更换服务器主机密钥

在断开连接的状态下，展开「已核对主机指纹」，选择「预存备用指纹」。从独立的管理控制台核对新指纹，再保存到本机。同一地址和端口下的所有账号都将信任这两枚指纹。请在每台使用该服务器的设备上分别操作。

服务器切换后点「重新核验」。如果服务器出示了预存指纹，再点「确认启用并移除旧指纹」。取消换钥计划时可以直接移除备用指纹。遇到计划外变更时先向管理员确认，客户端不会自动信任陌生指纹。

## 使用方式

左栏切换会话、新建或恢复 Codex、Claude、AGY 对话。每种助手只展示自身可用的模型和思考强度。对话视图按面板和会话身份发送消息，支持 Markdown、表格、公式、代码块和提问目录。桌面版还支持拖入文件、粘贴截图和按需预览回复中的服务器图片。

侧栏和对话标题同步显示[助手状态](docs/status.md)。其他设备发起任务时也能看到「工作中」「等待回答」「刚完成」和「空闲」。状态未知时可手动刷新。需要回应提问时，点对话下方的提示进入终端，确认目标后再操作。

### 会话正在核对时

客户端优先核对前台进程实际持有的会话写锁和打开的记录文件。如果写锁由 Codex `app-server` 持有，还要确认终端与它的连接，以及完整标题是否唯一匹配。

暂时无法确认时，客户端保留已显示的对话，暂停发送并自动复查。「只读终端」可查看面板画面，不会切换共享焦点。助手提问、面板列表失败或对话解析迟迟未恢复时，可从左栏直接进入[Herdr 终端](#直接操作-herdr)。

### 看进度和长回复

助手把公开说明、工具活动和最终答案写入历史后，三端都会按原顺序显示。工作中每次读取结束后约 1.3 秒再查一次。上翻时保留阅读位置，出现「有新进展」时点它回到末尾。若历史还没更新，展开「实时终端输出」可以只读查看当前面板最近 40 行。预览在屏幕内约每 1.5 秒更新，收起后停止，不会改变共享焦点。

长消息按段传输，客户端自动补读相邻分段，合并后再排版。超过当前阅读窗口时，点「加载前段」「加载后续分段」或页边的翻页按钮继续读。提问正文、目录和历史标题会去掉成对的 `<pasted_content>` 包装，服务器原文保持不变。

### 直接操作 Herdr

连接后点左栏底部「终端 · Herdr · 共享焦点」。此入口直接显示已连接的 Herdr 终端，不依赖助手识别或面板列表。进入时保留服务器当前焦点。**先看清屏幕上实际选中的面板再按键**，其他设备也能切换共享焦点。对话页按面板进入的终端则会尝试聚焦该面板。点「对话」返回阅读，断线重连后需要重新进入。关闭远端终端会影响所有设备，已保存的历史仍可恢复。

### 朗读回复

可选功能。在「设置 → 语音朗读」填入自己的 DeepSeek API Key 并保存，选择音色后试听，或点助手回复下方的「朗读回复」。确认后应用把该条已显示的正文分段发送给 [DeepSeek 语音合成服务](https://api-docs.deepseek.com/zh-cn/guides/tts/)，跳过代码块和公式。试听、朗读均可能计费。请勿朗读不应发给第三方的内容。可暂停、继续、停止或在设置中清除本机 API Key。

播放时可以选 0.75×、1×、1.25×、1.5×、1.75× 和 2×，本机会记住倍速。时间按原音频计算，尚未合成完的总时长会标「约」。点进度条或拖动后松手即可跳转，也可以用方向键调整，或跨段前进、后退 15 秒。暂停时跳转仍保持暂停。

一次最多预取下一段。只在内存里保留当前回复的音频，最多 8 段、16 MiB。回听已移出缓存的段落前会再次询问。切换回复、退出会话或停止时清空缓存，应用进入后台会暂停播放。

### 排查助手兼容性

连上服务器后打开「设置 → 服务器自检 → 开始自检」。自检读取 Herdr 和三种助手的 11 项兼容性信号。点每项的「详情与建议」查看原因和操作步骤。历史读取失败时会标明受影响的来源，已显示的对话仍可阅读。无法核实运行状态时先暂停恢复，避免重复启动。没有运行中的样本时会明确说明，不能据此判断助手损坏。反馈时提供异常项和错误码即可，无需附上对话、密钥或服务器地址。自检不会启动助手，也不会切换终端。

### 维护已上传的附件

[附件维护指南](docs/attachments.md) 提供手动预览和按需清理的脚本。旧对话可能仍引用这些文件，请先核对清单。应用不会自动删除服务器上的附件。

## 设备与登录权限

主机指纹校验防止连到冒充的服务器。面板身份校验降低误发消息和误关会话的风险。两者都无法阻止持有有效私钥的人从其他 SSH 客户端登录。手机或电脑遗失时应立即从独立的管理入口撤销授权。若要限制远端权限，请使用权限合适的独立 Linux 账号。

每台设备建议使用独立的密钥，方便单独撤销。保留一条已经验证可用的 SSH 或控制台连接。使用默认 OpenSSH 配置时，以目标账号打开 `~/.ssh/authorized_keys`，在末尾**另起一行追加**复制的完整公钥，保留全部已有行。目录和文件应由目标账号拥有，权限通常为 700 和 600。仅把公钥放到服务器，私钥留在本机。配置了自定义授权来源时请联系管理员。

- **核对和撤销。** 在目标账号运行 `ssh-keygen -lf ~/.ssh/authorized_keys -E sha256`，用[公钥指纹](https://man.openbsd.org/ssh-keygen.1#l)和完整公钥核实设备身份。设备遗失、停用或换钥时，先验证另一种登录方式，只删除对应设备的授权行，保留其他设备，再用独立的新连接验证。多台服务器分别处理。删除授权不能主动断开已有登录，必要时请管理员另行终止。
- **权限范围。** 普通公钥授权可能让持钥者以该账号执行任意命令。应用里的操作限制无法限制 SSH 账号本身的权限，具体取决于[服务器授权设置](https://man.openbsd.org/sshd.8#AUTHORIZED_KEYS_FILE_FORMAT)。请避免共用已解锁的设备或系统账号。
- **私钥存储。** Android 使用 Android Keystore 保护本机密钥，原生层在登录时读取，WebView 只接收公钥等公开信息。Windows 和 Mac 生成的设备密钥分别保存在凭据管理器和钥匙串。朗读服务凭据单独保存。

## 代码结构

| 目录 | 责任 |
| --- | --- |
| [core](core/README.md) | 独立 Rust 库，校验主机指纹，管理 SSH、PTY、命令、历史与附件 |
| [core/remote](core/remote) | 经 SSH 标准输入在服务器执行的 Python 脚本，核对面板身份并访问 Herdr 和各助手的历史 |
| [ui](ui) | 各客户端共用的服务器配置、会话管理、连接状态、终端输入缓冲、阅读器、公式和目录 |
| [desktop](desktop) | 桌面工作区、附件、快捷键、Windows 凭据管理器与 macOS 钥匙串 |
| [android](android) | 移动交互、设备密钥、选图、语音、系统栏和后台服务。保留含手写 Kotlin 的 [Android 原生工程](android/src-tauri/gen/android) |

## 自动测试与联调

下列检查使用本地回环 SSH、临时数据和模拟原生接口。实际设备联调另见[验证范围与操作步骤](docs/verification.md)。

在仓库根目录运行。使用 Rust stable、Node.js 24 和 npm workspaces。Python 测试使用 Linux 或 WSL。已有 Chromium 或 Edge 时可以通过 `CHROMIUM_PATH` 指定可执行文件，跳过浏览器安装。

三个 Rust 工程共用根目录的 `Cargo.lock`。按目标分别构建，避免桌面端专用的依赖特性进入 Android。升级依赖后运行 `python3 tools/check_workspace.py`，检查 Android、Windows、两种 Mac 架构和独立核心库的依赖树。

```sh
cargo test --locked --manifest-path core/Cargo.toml
cargo test --locked --manifest-path core/Cargo.toml --features desktop
python3 -I -B -m unittest discover -s core/tests -p 'test_herdr*.py'
npm ci
npm run lint
npm run format:check
npm run test:history
node --test ui/tests/speechPlayer.test.mjs
npx playwright install --with-deps --only-shell chromium
npm run build -w desktop
npm run test:ui -w desktop
npm run build -w android
npm run test:connection -w android
node android/scripts/md-cases.mts
npm run math-check -w android -- --dist dist
npm run test:ui -w android
```

## 打包与升级

Windows、macOS 和 Android 共用[白底炭黑的电脑、手机与 Agent 图标](desktop/src/mark.svg)。修改这份 SVG 后，在仓库根目录执行 `npm run icons`，同步生成三端图标及 Android 自适应、单色和通知栏资源。

Windows 参见[桌面构建说明](docs/desktop.md)。Android 使用 JDK 21、Android SDK 37、NDK 29 和 Rust 目标 `aarch64-linux-android`。配置好工具链和签名后，在仓库根目录执行 `npm run build -w android` 和 `npm run tauri -w android -- android build --target aarch64 --apk --ci`。

Android CI 使用临时证书。日常安装包由本机发布密钥重新签名。升级时保持正式证书与应用 ID `com.example.claudedeck` 一致，直接覆盖安装。旧包名、设备存储键、桥接标识和服务器图片目录为兼容既有安装而保留。私钥、签名文件及密码不得提交。

## 许可证

Herdr Remote 的项目代码采用 [MIT 许可证](LICENSE)。第三方依赖沿用各自的许可证。
