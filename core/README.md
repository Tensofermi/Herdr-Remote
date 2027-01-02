# herdr-core

独立的 Rust 库，连接用户指定的 SSH 服务器并进入 Herdr 默认会话。[Android](../android/src-tauri/src/ipc.rs) 和[桌面端](../desktop/src-tauri/src/ipc.rs) 使用各自的 Tauri 适配器。主机信任记录、设备凭据和平台界面由宿主管理。

## 接入客户端

1. 添加本目录的路径依赖并启动 Tokio 运行时。创建 `Profile { host, port, user, herdr_path, pin, next_pin, work_dirs }`。路径为空时在远端检查 `$HOME/.local/bin/herdr` 和非交互式 `PATH`，指定路径时使用以 `/herdr` 结尾的绝对路径。配置项不接受 shell 命令。默认使用 `WorkDirs::default()`，可为每条连接单独覆盖 `cx`、`cc`、`gm` 的[工作目录](../README.md#助手工作目录)。
2. 首次连接前调用 `probe(&profile)` 获取主机指纹。它只握手，不提交登录密钥。由用户通过独立渠道核实后将指纹写入 `pin`。客户端按主机和端口分别保存信任记录。计划换钥时可传入独立核对过的 `nextPin`，主指纹仍然必填。单次 SSH 连接的首次握手及后续重新协商都必须使用同一枚主机密钥。指纹不匹配时暂停连接，禁止静默覆盖。
3. 在原生端生成或加载 OpenSSH 密钥。`keygen` 返回私钥和公钥，只有公钥用于显示和授权。用 `test_connection(private_key, &profile)` 验证主机、登录和 Herdr 可执行路径。另见[授权与撤销](../README.md#设备与登录权限)。
4. 每个独立终端持有一个 `Arc<Sessions>`。实现 `TerminalEvents`，将 `data(gen, bytes)` 转交给终端渲染器，处理 `closed(gen, error)`。接收端消失时返回 `false`。调用 `open(events, private_key, cols, rows, gen, profile)`，示例见 [lib.rs](src/lib.rs)。非零连接编号 `gen` 严格递增，新连接取代同一实例内的旧连接。只接收当前编号的事件，重连后不重放输入。
5. 原始终端用 `write`、`resize`、`ping`、`close`，直接操作时跟随 Herdr 共享焦点。对话视图先调用 `panes`，提交时将面板 ID、终端 ID、会话绑定值一起传回。目标变化后刷新列表，不能把未完成的发送转给其他面板。面板查询异常时仍应允许用户查看已连接的 Herdr 终端。

## 接口契约

[contract.rs](src/contract.rs) 定义远端响应的 Rust 结构和前端类型来源。修改结构后从仓库根目录执行 `cargo test --manifest-path core/Cargo.toml contract::wire_types::write -- --ignored`，把生成的 [wire.generated.ts](../ui/direct/wire.generated.ts) 一起提交。常规测试检查生成文件是否一致，并验证 Python 产生的样例。更新助手格式时参照[样本记录](tests/fixtures/providers/README.md)。

面板和历史列表附带可选的 `sharedName` 与 `nameRevision`。版本 0 表示从未命名，缺少版本时禁止共享写入。调用 `Sessions::rename` 时提交打开编辑器后开始修改时的版本，空名称表示清除。冲突返回最新名称及版本，客户端应保留输入并让用户决定。写入结果不明确时只重新读取，不自动重发。

侧栏「最近」仅在确认会话后读取消息时间。Codex 查询该会话最后一条提问或回复，Claude Code 和 AGY 从日志末尾向前查找完整的公开消息，最多回看 8 MiB。同一 SSH 读取连接在重新核对身份与文件后，可复用未变化日志的时间戳，最多缓存 128 条，不存正文。缺少有效时间的会话排在末尾。文件修改时间、焦点和工具活动不参与排序。

[名称存储](remote/herdr_aliases.py)按服务器账号、助手和会话 ID 隔离。每次完整列表读取一次 JSON，空探针不读取。写入使用独立文件锁、同目录原子替换及 2 MiB 上限。清除时保留版本，防止迟到的请求恢复旧名称。目录权限为 `0700`，文件为 `0600`。遇到异常权限、符号链接或损坏文件时保留原文件，停用共享写入。

## 代码边界

| 文件 | 负责内容 |
| --- | --- |
| [ssh.rs](src/ssh.rs) | 校验服务器配置、探测并核对主机公钥指纹、登录、定位 Herdr、建立独立命令通道 |
| [session.rs](src/session.rs) | PTY 生命周期、连接编号、异步读写与事件 |
| [commands.rs](src/commands.rs) | 校验参数，封装目录、模型、历史、操作和上传请求 |
| [files.rs](src/files.rs) | 三端共用受限图片和 HTML 预览，`desktop` 特性另提供普通文件上传与下载目录保存 |
| [device.rs](src/device.rs) | 生成兼容 OpenSSH 的设备密钥 |
| [remote/](remote/) | 在 Linux 主机核对进程身份，适配三种助手和 Herdr 的本地接口 |
| [native/speech.rs](native/speech.rs) | 客户端按需引入的朗读模块，独立使用本机凭据和 HTTPS |

远程脚本以编译时资源随应用发布。查询与操作均使用已经认证的 SSH 连接，脚本和请求通过标准输入传递。面板列表、实时输出和历史查询共用一个按需启动的只读 Python 进程，断开 SSH 即退出。每次读取都重新核对目标，不缓存进程身份、文件或数据库连接。每条响应带编号，超时或错序会丢弃整个读取通道。下一次刷新可重新建立，直接终端和写操作保持独立。读取历史不要求切换桌面焦点。新建、恢复和关闭会影响服务器端的真实面板，客户端应保留现有的请求编号、确认与状态核对流程。

## 本地检查

在本目录执行 `cargo test --locked`、`cargo test --locked --features desktop` 和 `cargo fmt --check`。Linux 或 WSL 另执行 `python3 -I -B -m unittest discover -s tests -p 'test_herdr*.py'`。测试使用临时目录、模拟进程、独立 Bash PTY 和本机回环 SSH，详见[验证范围](../docs/verification.md)。
