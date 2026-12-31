# 从空白服务器开始使用 Herdr Remote

**只用终端，完成前 3 步就能连接。** 要在手机或电脑上新建和恢复 AI 对话，再完成第 4、5 步。已有能通过 SSH 登录的普通账号和基础工具，可以从[安装 Herdr](#2-安装-herdr)开始。

服务器运行 [Herdr](https://github.com/herdrdev/herdr)，手机和电脑安装 [Herdr Remote](https://github.com/Tensofermi/Herdr-Remote/releases/latest)。客户端通过 SSH 运行自带的辅助脚本，不会自动安装 Herdr 或助手。服务器无须克隆本仓库、部署额外后端或开放应用端口。

以下以 Ubuntu 24.04 和 Bash 为例。云厂商不限。请保留一条可用的管理连接，直到新用户成功登录。

## 1. 管理员准备账号

通过云控制台或已有的管理员账号操作。缺少基础工具时执行以下命令。若还没有 SSH 服务，按 [Ubuntu OpenSSH 指南](https://ubuntu.com/server/docs/how-to/security/openssh-server/)安装并启用 `openssh-server`。在云防火墙和系统防火墙中允许可信来源访问 SSH 端口（默认 22），确保允许公钥登录、交互终端（PTY）和远程命令执行。

```bash
sudo apt-get update
sudo apt-get install -y bash python3 curl ca-certificates git nano
```

给另一位使用者创建普通用户。下例用 `dev`，请把后续的用户名一起替换。已有账号可跳过创建，直接以该账号登录。

```bash
sudo adduser --disabled-password dev
sudo -iu dev
```

**从这里起，用目标用户执行命令，不加 sudo。** 运行 `whoami` 和 `echo "$HOME"`，本例应分别显示 `dev` 和 `/home/dev`。后续所有 `~` 都指这个主目录。

多人共用服务器时，每人使用独立的 Linux 账号、设备密钥和助手登录。不要把管理员的私钥、登录凭据、记忆目录或历史记录复制过来。普通用户的主目录应限制他人访问，不授予不必要的管理员权限。各账号仍共享系统资源，服务器管理员也能访问用户文件。

## 2. 安装 Herdr

下面的命令按**服务器 CPU 架构**下载 [Herdr v0.9.5](https://github.com/herdrdev/herdr/releases/tag/v0.9.5)，校验 SHA-256 后安装到当前用户的 `~/.local/bin/herdr`。这是 Herdr Remote 0.7.8 的适配版本。[仓库联调](verification.md)使用 Linux x86_64。Linux ARM64 安装包已核对文件类型和校验值，尚未在 ARM64 服务器上运行验证。

```bash
(
  set -eu
  case "$(uname -m)" in
    x86_64)
      arch=x86_64
      sha=14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d
      ;;
    aarch64|arm64)
      arch=aarch64
      sha=17d7536f2da50859523680ef279dffcac8e4a235f4e46fe8da6c2ec44141897c
      ;;
    *) echo "请到 Herdr 发布页确认服务器架构" >&2; exit 1 ;;
  esac
  dest="$HOME/.local/bin/herdr"
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    echo "已存在 $dest，请先核对版本" >&2
    exit 1
  fi
  tmp=$(mktemp)
  trap 'rm -f "$tmp"' EXIT
  curl -fL --proto '=https' --proto-redir '=https' \
    "https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-linux-$arch" -o "$tmp"
  printf '%s  %s\n' "$sha" "$tmp" | sha256sum --check -
  install -D -m 755 "$tmp" "$dest"
  "$dest" --version
)
```

看到 `herdr 0.9.5` 即可继续。若已有安装，可运行 `~/.local/bin/herdr --version` 核对。安装在其他位置时，在客户端的「Herdr 安装路径」填写可执行文件的绝对路径。

## 3. 授权设备并连接

1. 在 [Android](android.md#第一次登录) 或 [Windows、macOS](desktop.md#安装与连接) 上添加服务器。填写主机地址、SSH 端口和用户名 `dev`。按上一步安装时，「Herdr 安装路径」留空。
2. 点「获取主机指纹」。通过云控制台或管理员独立核对指纹，一致后再信任。核对方法见[第一次连接](../README.md#第一次连接)。
3. 手机上点「生成手机密钥」，电脑上点「生成设备密钥」，然后点「复制公钥」。可通过可信渠道把公钥发给管理员。电脑上已有获 `dev` 账号授权的密钥时，可直接选用并跳过下一步。
4. 在服务器上以 `dev` 身份执行下面的命令。使用默认 OpenSSH 授权文件时，将这台设备的**完整公钥**另起一行追加到文件末尾，保留原有内容。按 Ctrl+O、回车保存，按 Ctrl+X 退出。

   ```bash
   mkdir -p ~/.ssh
   chmod 700 ~/.ssh
   touch ~/.ssh/authorized_keys
   chmod 600 ~/.ssh/authorized_keys
   nano ~/.ssh/authorized_keys
   ```

   退出编辑器后运行 `ssh-keygen -lf ~/.ssh/authorized_keys -E sha256`，将新增公钥的指纹与设备显示的指纹比对。私钥始终留在设备上。

5. 点「测试连接」，看到「SSH 登录成功，已找到 Herdr」后，点连接按钮进入默认会话。打开「终端」运行 `whoami`，确认显示 `dev`。**到这里就能用终端了。**

每台新设备单独授权。自己的手机和电脑连接同一服务器账号，就能接续同一个默认会话。另一位使用者应连接自己的账号。详见[设备与登录权限](../README.md#设备与登录权限)。

## 4. 按需安装助手并配置启动脚本

可以在刚连上的 Herdr 终端中完成。运行 `ls /proc/self/fd`，应能看到数字编号。确认服务器能访问所选助手的服务，只安装要用的助手。

下表的命令会下载并立即执行官方脚本。先核对来源。如果希望先检查脚本，可以把安装命令的管道部分换成 `-o install.sh`，在空目录中下载并查看文件，确认后再用表中对应的 `sh` 或 `bash` 运行。

| 助手 | Linux 安装命令 | 远程登录命令 |
| --- | --- | --- |
| [Codex CLI](https://github.com/openai/codex#installing-and-running-codex-cli) | `curl -fsSL https://chatgpt.com/codex/install.sh \| sh` | `codex login --device-auth` |
| [Claude Code](https://code.claude.com/docs/en/setup) | `curl -fsSL https://claude.ai/install.sh \| bash` | `claude auth login` |
| [Google Antigravity CLI（AGY）](https://antigravity.google/docs/getting-started/?app=antigravity&tab=cli) | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `agy login --no-browser` |

Herdr Remote 新建和恢复会话时会调用交互式 Bash 函数。下面的配置创建三个默认工作目录，把启动函数追加到 `~/.bashrc`，并将模型和恢复参数原样传给助手。

先执行 `type cx cc gm`。新账号提示找不到命令是正常的。若有同名别名或函数，请先处理冲突。配置后，交互终端中的 `cc` 会启动 Claude Code，编译 C 程序可用 `/usr/bin/cc`。

```bash
mkdir -p ~/Codex ~/Claude ~/Gemini
if ! grep -Fxq '# Herdr Remote launchers' ~/.bashrc; then
  cat >> ~/.bashrc <<'BASH'

# Herdr Remote launchers
export PATH="$HOME/.local/bin:$PATH"
cx() {
    cd "$HOME/Codex" || return
    codex "$@"
}
cc() {
    cd "$HOME/Claude" || return
    claude "$@"
}
gm() {
    cd "$HOME/Gemini" || return
    agy "$@"
}
BASH
fi
source ~/.bashrc
declare -F cx cc gm
```

看到 `cx`、`cc`、`gm` 表示函数已加载。只用同名 alias 无法通过启动检查。若要换目录，请同时调整函数和各台设备上的[助手工作目录](../README.md#助手工作目录)，目录必须已存在且不能经过符号链接。

## 5. 登录并验证

在目标用户的终端中，逐个运行上表中已安装助手的登录命令，按提示在浏览器中完成授权。首次运行 `cx`、`cc` 或 `gm` 时，按提示完成初始化和工作目录确认。只登录自己获授权使用的账号。

在客户端打开「设置 → 服务器自检 → 开始自检」，检查 Herdr、默认会话和启动函数。首次对话前，未安装或尚未使用的助手可能显示「暂无样本」。在侧栏点「新建会话」，选已登录的助手，确认可以打开对话。需要跨设备使用时，在另一台设备上选中同一面板验证。

| 遇到的问题 | 先检查什么 |
| --- | --- |
| 服务器未接受密钥 | 确认公钥登记在客户端填写的账号下，核对设备指纹。检查主目录、`~/.ssh` 与授权文件的归属，确保其他用户不能写入。 |
| SSH 登录成功但找不到 Herdr | 在目标账号下执行 `~/.local/bin/herdr --version`，检查是否误装到了管理员的主目录。 |
| 能进终端，无法新建或恢复助手 | 在新的 Bash 面板中执行 `declare -F cx cc gm`，再运行 `command -v python3 codex claude agy`，确认 Python 3 和已安装的助手都显示了可执行文件路径。 |
| 历史为空或无法查看额度 | 核对 Linux 账号、工作目录和助手登录状态。依赖代理时，另查[额度查询的代理设置](../README.md#查看账号额度)。 |
