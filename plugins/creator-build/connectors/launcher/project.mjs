import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { LaunchError, remaining } from './common.mjs';
import { readJsonFile } from '../../shared/json.mjs';
import { samePath } from '../../shared/platform-paths.mjs';

// No binding (including after an explicit unbind) grants permission to
// launch a second editor for the same project. Check at dispatch time only.
export function assertProjectAvailable(host, processes, app, project) {
  const occupied = processes.some(entry =>
    (host.isExecutable(entry, app.executable) || /[\\/]CocosCreator[^\\/]*\.exe$/i.test(entry.executablePath) ||
      /\.app\/Contents\/MacOS\/CocosCreator /.test(entry.command)) &&
    ['--project', '--path'].some(flag => host.hasProjectArgument(entry, flag, project)));
  if (occupied) throw new LaunchError('startup', '选定工程已有运行实例，请使用原绑定重新接入或先退出原实例');
}

export function assertProjectCreationAllowed(signal) {
  if (signal?.aborted)
    throw Object.assign(new LaunchError('project-create', '已停止，尚未发起工程创建'), { outcome: 'stopped' });
}

// The same path can point to a newly created project. Do not use mtime:
// Creator legitimately updates the project on first open.
export async function projectIdentity(path) {
  const entry = await lstat(path, { bigint: true });
  if (!entry.isDirectory() || !entry.ino || !samePath(await realpath(path), path))
    throw new LaunchError('project', '无法核实原始工程目录');
  return [entry.dev, entry.ino, entry.birthtimeNs].join(':');
}

export async function readProject(input, version, { justCreated = false } = {}) {
  if (typeof input !== 'string' || !isAbsolute(input)) throw new LaunchError('project', '请选择绝对工程路径');
  const project = await realpath(input);
  const major = Number(version.split('.')[0]);
  if (major !== 2 && major !== 3) throw new LaunchError('project', '仅支持 Creator 2.x 和 3.x 工程格式');
  const meta = await readJsonFile(join(project, major === 2 ? 'project.json' : 'package.json'));
  if (!(await stat(join(project, 'assets'))).isDirectory()) throw new LaunchError('project', '工程缺少 assets 目录');
  const declared = major === 2 ? meta.version : meta.creator?.version;
  // Dashboard has already registered a newly created project for the selected
  // editor. Creator 3.8 updates template metadata during its first launch.
  if (!justCreated && declared && declared !== version)
    throw new LaunchError('project', '工程声明版本与选定的 Creator 不一致');
  return { project, projectFlag: major === 2 ? '--path' : '--project' };
}

export async function creationDestination(input) {
  if (typeof input !== 'string' || !isAbsolute(input))
    throw new LaunchError('project-create', '请提供 QA 确认的完整工程路径');
  const name = basename(input);
  if (!/^[a-zA-Z0-9_-]+$/.test(name))
    throw new LaunchError('project-create', '工程目录名称只支持字母、数字、下划线和连字符');
  const directory = await realpath(dirname(input));
  if (!(await stat(directory)).isDirectory()) throw new LaunchError('project-create', '工程父目录必须已存在');
  const project = join(directory, name);
  const existing = await lstat(project).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (existing) throw Object.assign(new LaunchError('project-create', '工程目标路径已存在，请明确选择已有工程'), {
    reasonCode: 'destination_exists',
  });
  return { directory, name, project };
}

export async function lookupGiTemplate(version, until) {
  const catalogue = new URL('https://creator-api.cocos.com/api/cocoshub/getTemplatesAndDemos');
  catalogue.search = new URLSearchParams({ language: 'zh', item_type: 'template', creator_version: version });
  let data;
  try {
    const response = await fetch(catalogue, {
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(12000, remaining(until, 'project-template'))),
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const payload = await response.json();
    if (payload.status !== 0 || !Array.isArray(payload.data)) throw new Error('目录返回格式异常');
    data = payload.data;
  } catch (error) {
    throw new LaunchError('project-template', '读取 Cocos GI 模板目录失败：' + error.message);
  }
  const matches = data.filter(item => item?.name === 'GI 游戏模板');
  if (!matches.length) throw Object.assign(new LaunchError('project-template', '所选 Creator 版本没有可用的 GI 模板'), {
    reasonCode: 'template_unavailable',
  });
  if (matches.length !== 1) throw new LaunchError('project-template', '所选 Creator 版本的 GI 模板记录不唯一');
  const item = matches[0];
  const url = URL.canParse(item.download_url) ? new URL(item.download_url) : null;
  if (url?.protocol !== 'https:' || url.hostname !== 'download-cn.cocos.com' || url.username || url.password ||
      url.port || typeof item.uuid !== 'string' || !item.uuid || typeof item.project_uuid !== 'string' ||
      !item.project_uuid || typeof item.supported_editor !== 'string' || !item.supported_editor)
    throw new LaunchError('project-template', 'Cocos GI 模板记录缺少有效的来源信息');
  return {
    id: item.uuid, projectId: item.project_uuid, name: item.name,
    url: url.href, image: typeof item.icon === 'string' ? item.icon : undefined,
    supportedEditor: item.supported_editor,
  };
}
