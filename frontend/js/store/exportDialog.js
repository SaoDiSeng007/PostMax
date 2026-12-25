// ---------------------------------------------------------------------------
// 导出接口文档：导出对话框状态与导出动作（OpenAPI / YAML）
// ---------------------------------------------------------------------------
import { dump as dumpYaml } from 'js-yaml';
import { reactive } from 'vue';
import { downloadText } from '../download.js';
import { buildDocument, exportFileName } from '../openapiExport.js';
import { activeEnv, activeProject, activeUser, projectEnvironments } from './core.js';
import { publicScripts } from './publicScript.js';

// ---------------------------------------------------------------------------
// 接口导出（OpenAPI 3.0）
//
// 只读快照：不碰任何存档数据，导出失败也不会留下半截状态。
// 弹窗导出完不自动关 —— warnings 值得人看一眼，关了就再也找不回来。
// ---------------------------------------------------------------------------

export const exportDialog = reactive({
  open: false,
  error: '',
  warnings: [],
  /** 成功导出后写这里，弹窗拿它显示「已导出：xxx」 */
  exportedName: '',
});

export function openExport() {
  exportDialog.open = true;
  exportDialog.error = '';
  exportDialog.warnings = [];
  exportDialog.exportedName = '';
}

export function closeExport() {
  exportDialog.open = false;
  exportDialog.error = '';
  exportDialog.warnings = [];
  exportDialog.exportedName = '';
}

/**
 * 按弹窗选项生成文档并触发浏览器下载。
 *
 * 文档里的 `x-posmax-collections` 是**文件格式**的一部分（别的工具不认，但 PostMax
 * 自己回导要靠它），所以照旧写一个条目：名字取项目名，目录树与请求原样带出去。
 * 回导时这个条目会变成一个同名顶层目录（见 confirmImport）—— 也叫「接口」，
 * 划分清楚，导两次不会越堆越深。
 *
 * @param {{scope:'project'|'selected', selection?:string[],
 *          includeEnv?:boolean, format?:'json'|'yaml', version?:'3.0'|'3.1'}} opts
 */
export function runExport(opts = {}) {
  const project = activeProject.value;
  if (!project) {
    exportDialog.error = '没有活动项目。';
    return;
  }

  const all = project.requests || [];
  const picked =
    opts.scope === 'selected' ? all.filter((r) => (opts.selection || []).includes(r.id)) : all;
  if (!picked.length) {
    exportDialog.error = '选定的范围里没有可导出的请求。';
    return;
  }

  // 目录树：全量导出原样全带（空目录也是项目样子的一部分）；
  // 选定范围只带被选请求所在的目录及其祖先 —— 文档就该是它导出的样子，
  // 选 3 个请求却带着 28 个目录，回导会凭空多出一堆空壳
  let dirs = project.dirs || [];
  if (opts.scope === 'selected') {
    const byId = new Map(dirs.map((d) => [d.id, d]));
    const keep = new Set();
    picked.forEach((r) => {
      let cursor = r.dirId;
      while (cursor && byId.has(cursor) && !keep.has(cursor)) {
        keep.add(cursor);
        cursor = byId.get(cursor).parentId;
      }
    });
    dirs = dirs.filter((d) => keep.has(d.id));
  }

  const title = project.name;
  const collections = [
    {
      name: project.name,
      // 目录树一并带上，回导时能还原层级
      dirs,
      requests: picked,
    },
  ];

  try {
    const withEnv = opts.includeEnv === true;
    const { doc, warnings } = buildDocument({
      title,
      description: project.description,
      specVersion: opts.version === '3.1' ? '3.1' : '3.0',
      collections,
      // 引用了公共脚本的请求，导出时写出实脚本（草稿优先，库里兜底）
      publicScripts: project.publicScripts || [],
      // 环境的值（含账号里的 token）原样写出 —— 勾选项上的警示归弹窗管。
      // 只导当前项目的环境：别的项目的账号不该跟着这份文档跑到别人手里
      environments: withEnv ? projectEnvironments.value : undefined,
      activeEnvName: withEnv ? activeEnv.value?.name || '' : '',
      activeUserName: withEnv ? activeUser.value?.name || '' : '',
    });

    const asYaml = opts.format === 'yaml';
    const text = asYaml ? dumpYaml(doc) : JSON.stringify(doc, null, 2);
    const filename = exportFileName(title, asYaml ? 'yaml' : 'json');
    downloadText(filename, text, asYaml ? 'text/yaml;charset=utf-8' : 'application/json;charset=utf-8');

    exportDialog.warnings = warnings;
    exportDialog.exportedName = filename;
  } catch (e) {
    exportDialog.error = e?.message || String(e);
  }
}

