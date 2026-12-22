import nunjucks, { Template, type Environment } from 'nunjucks';
import sqlstring from 'sqlstring';
import { NunjucksConverter } from './NunjucksConverter';
import { SqlUtil } from './SqlUtil';

const compiler = (nunjucks as any).compiler;
const envs: Record<string, Environment> = {};

export interface SqlTemplateSource {
  path: string;
  sql: string;
  source: string;
}

export interface PrecompiledSqlTemplate {
  path: string;
  sql: string;
  create: () => { root: (...args: any[]) => void };
}

let precompiled: Map<string, PrecompiledSqlTemplate> | undefined;

/** Install the templates embedded by the application build before loading DAOs. */
export function registerPrecompiledSql(templates: readonly PrecompiledSqlTemplate[]) {
  precompiled = new Map(templates.map(template => [ template.path, template ]));
}

const ROOT_RENDER_FUNC = Symbol('rootRenderFunc');
const RUNTIME = Object.assign({}, nunjucks.runtime, {
  escapeSQL: function escapeSQL(this: any, key, value) {
    // 如果是预定义 block 则不转义
    if (this.env.globals[key]) return value;
    return sqlstring.escape(value, true, this.env.timezone);
  },
});

function compileSource(sql: string, path: string, env: Environment): string {
  // Nunjucks' public Environment typings omit its compiler inputs.
  const { asyncFilters, extensionsList, opts } = env as any;
  const source = compiler.compile(sql, asyncFilters, extensionsList, path, opts);
  // Apply the DAL escaping rules both when emitting a module and at runtime.
  const funcs = [
    'convertNormalVariableCode', // 普通变量
    'convertTernaryCode', // 三目运算
    'convertNestedObjectCode', // 对象中的变量，如 `user.id`
    'convertValueInsideFor', // for 中的值需要转义
  ];

  return funcs.reduce((source, func) => NunjucksConverter[func](source), source);
}

/**
 * compile the string into function
 * @see https://github.com/mozilla/nunjucks/blob/2fd547f/src/environment.js#L571-L592
 */
function _compile(this: any) {
  const entry = precompiled?.get(this.path);
  // A dynamic extension can replace SQL without changing its template name.
  const props = entry && entry.sql === this.tmplStr
    ? entry.create()
    // eslint-disable-next-line no-new-func
    : new Function(compileSource(this.tmplStr, this.path, this.env))();

  this.blocks = this._getBlocks(props);
  this[ROOT_RENDER_FUNC] = props.root;
  this.rootRenderFunc = function(env, context, frame, _runtime, cb) {
    /**
     * 1. 将 runtime 遗弃，用新的
     * 2. 移除 SQL 语句中多余空白符
     */
    return this[ROOT_RENDER_FUNC](env, context, frame, RUNTIME, function(err, ret) {
      // istanbul ignore if
      if (err) return cb(err, ret);
      return cb(err, SqlUtil.minify(ret || ''));
    });
  };
  this.compiled = true;
}

export class NunjucksUtils {
  static templatePath(modelName: string, sqlName: string) {
    return `egg-dal:MySQL:${modelName}:${sqlName}`;
  }

  static precompile(modelName: string, sqlName: string, sql: string): SqlTemplateSource {
    const path = this.templatePath(modelName, sqlName);
    return { path, sql, source: compileSource(sql, path, this.createEnv(modelName)) };
  }

  static createEnv(modelName: string) {
    if (envs[modelName]) return envs[modelName];

    const env = envs[modelName] = nunjucks.configure({
      autoescape: false,
    });

    return env;
  }

  static compile(modelName: string, sqlName: string, sql: string) {
    // istanbul ignore if
    if (!envs[modelName]) {
      throw new Error(`you should create an Environment for ${modelName} first.`);
    }

    const template = new Template(sql, envs[modelName], this.templatePath(modelName, sqlName), false);

    // 做一些 hack，使得支持 MySQL 的一些 Escape
    (template as any)._compile = _compile;
    (template as any).compile();

    return template;
  }
}
