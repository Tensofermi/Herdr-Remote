// The SSH peer controls the payload. Only show locally defined messages.
const providers = { codex: 'Codex', claude: 'Claude Code', agy: 'AGY' };
const reasons = {
  missing: '找不到历史文件，请确认助手已在该目录保存过对话。',
  permission: '当前 SSH 用户无法读取历史文件，请检查访问权限。',
  busy: '历史数据库正忙，请稍后刷新。',
  schema: '历史格式与当前版本不兼容，请运行服务器自检。',
  database: '无法读取历史数据库，请运行服务器自检。',
  io: '历史文件读取失败，请稍后刷新或运行服务器自检。',
};

export function readWarning(code?: string | null): string {
  if (!code) return '';
  switch (code) {
    case 'agy_filtered':
      return 'AGY 有一段内容含无法确认的内部标记，已隐藏。可展开「实时终端输出」核对。';
    case 'workspace_unavailable':
      return '工作目录不可用。请核对服务器设置里的路径、访问权限和符号链接。';
    case 'activity_unverified':
      return '暂时无法确认哪些会话正在运行。为避免重复启动，已暂停恢复，请刷新历史。';
    case 'history_partial':
      return '部分历史记录无法读取，当前仅显示可用内容。请刷新或运行服务器自检。';
  }
  const match = /^(codex|claude|agy)_history_(missing|permission|busy|schema|database|io)$/.exec(code);
  if (!match) return '未能完整读取历史，请刷新或运行服务器自检。';
  return (
    providers[match[1] as keyof typeof providers] +
    ' · ' +
    reasons[match[2] as keyof typeof reasons] +
    ' [' +
    match[0] +
    ']'
  );
}
