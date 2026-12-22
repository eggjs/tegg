import assert from 'node:assert';
import { compileFunction } from 'node:vm';
import { TableModel } from '@eggjs/dal-decorator';
import { SqlType } from '@eggjs/tegg-types';
import { Foo } from './fixtures/modules/dal/Foo';
import { NunjucksUtils, registerPrecompiledSql } from '../src/NunjucksUtil';
import { SqlMapLoader } from '../src/SqlMapLoader';
import { TableSqlMap } from '../src/TableSqlMap';
import { BaseFooDAO } from './fixtures/modules/dal/dal/dao/base/BaseFooDAO';

describe('test/TableSqlMap.test.ts', () => {
  afterEach(() => registerPrecompiledSql([]));

  it('precompiles built-in and custom SQL while keeping blocks and parameters dynamic', () => {
    const loader = new SqlMapLoader(TableModel.build(Foo), BaseFooDAO, console);
    const expected = loader.load();
    const templates = loader.precompile();
    assert(templates.some(t => t.path.endsWith(':findByPrimary')));
    assert(templates.some(t => t.path.endsWith(':customFind')));
    assert(!templates.some(t => t.path.endsWith(':allColumns')));
    let hits = 0;
    registerPrecompiledSql(templates.map(({ path, sql, source }) => {
      const factory = compileFunction(source);
      return { path, sql, create() {
        hits++;
        return factory();
      } };
    }));
    const actual = loader.load();
    assert.equal(hits, templates.length);
    for (const name of [ 'first', "O'Brien" ]) {
      assert.deepStrictEqual(actual.generate('customFind', { name }, 'UTC'),
        expected.generate('customFind', { name }, 'UTC'));
    }
    assert.deepStrictEqual(actual.generate('findAll', {}, 'UTC'), expected.generate('findAll', {}, 'UTC'));
  });

  it('compiles missing and changed templates at runtime', () => {
    const original = NunjucksUtils.precompile('Dynamic', 'find', 'SELECT 1');
    registerPrecompiledSql([{ ...original, create: () => assert.fail('stale SQL') }]);
    const map = new TableSqlMap('Dynamic', {
      find: { type: SqlType.SELECT, sql: 'SELECT {{ id | param }}' },
      other: { type: SqlType.SELECT, sql: 'SELECT {{ name }}' },
    });
    assert.deepStrictEqual(map.generate('find', { id: 42 }, 'UTC'), { sql: 'SELECT ?', params: [ 42 ] });
    assert.deepStrictEqual(map.generate('other', { name: 'hello' }, 'UTC'), { sql: "SELECT 'hello'", params: [] });
  });

  it('preserves SQL escaping and the timezone chosen for each request', () => {
    const sql = 'SELECT {{ user.name }}, {{ time }}, {{ id | param }}';
    const makeMap = () => new TableSqlMap('Escaping', { find: { type: SqlType.SELECT, sql } });
    const data = { user: { name: "O'Brien" }, time: new Date('2026-01-01T00:00:00Z'), id: 1 };
    const normal = makeMap();
    const template = NunjucksUtils.precompile('Escaping', 'find', sql);
    const factory = compileFunction(template.source);
    registerPrecompiledSql([{ ...template, create: () => factory() }]);
    const embedded = makeMap();
    for (const timezone of [ 'Z', '+08:00' ]) {
      assert.deepStrictEqual(embedded.generate('find', data, timezone), normal.generate('find', data, timezone));
    }
    assert.notEqual(embedded.generate('find', data, 'Z').sql, embedded.generate('find', data, '+08:00').sql);
  });

  it('custom sql should work', () => {
    // const generator = new SqlGenerator();
    const fooModel = TableModel.build(Foo);
    // const sql = generator.generate(fooModel);
    const sqlMapLoader = new SqlMapLoader(fooModel, BaseFooDAO, console);
    const tableSqlMap = sqlMapLoader.load();
    const result = tableSqlMap.generate('findAll', {}, 'UTC');
    assert.equal(result.sql, 'SELECT `id`,`name`,`col1`,`bit_column`,`bool_column`,`tiny_int_column`,`small_int_column`,`medium_int_column`,`int_column`,`big_int_column`,`decimal_column`,`float_column`,`double_column`,`date_column`,`date_time_column`,`timestamp_column`,`time_column`,`year_column`,`var_char_column`,`binary_column`,`var_binary_column`,`tiny_blob_column`,`tiny_text_column`,`blob_column`,`text_column`,`medium_blob_column`,`long_blob_column`,`medium_text_column`,`long_text_column`,`enum_column`,`set_column`,`geometry_column`,`point_column`,`line_string_column`,`polygon_column`,`multipoint_column`,`multi_line_string_column`,`multi_polygon_column`,`geometry_collection_column`,`json_column` from egg_foo;');
    assert.deepEqual(result.params, []);
  });

  it('param filter should work for parameterized queries', () => {
    const fooModel = TableModel.build(Foo);
    const sqlMapLoader = new SqlMapLoader(fooModel, BaseFooDAO, console);
    const tableSqlMap = sqlMapLoader.load();
    const result = tableSqlMap.generate('customFind', { name: 'test' }, 'UTC');
    assert(result.sql.includes('name = ?'), 'SQL should contain ? placeholder');
    assert.deepEqual(result.params, [ 'test' ], 'params should contain the test value');
  });
});
