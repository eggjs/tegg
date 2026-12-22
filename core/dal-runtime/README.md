# `@eggjs/dal-runtime`

## Usage

Please read [@eggjs/tegg-dal-plugin](../../plugin/dal-plugin)

## Precompiling SQL templates

Build tools can call `SqlMapLoader.precompile()` for each DAO to move Nunjucks
compilation out of application startup. Each result contains the template
`path`, its original `sql`, and JavaScript `source` for the body of a factory
function. Only embed code generated from trusted application templates.

Generate one module that calls `registerPrecompiledSql` from `@eggjs/dal-runtime`
with all the `{ path, sql, create }` entries. Emit each `source` as the body of
`create()`. Import the generated module before loading the DAOs, using the
same copy of the runtime as the DAL plugin. Each registration replaces the
previous set.

The loader compiles missing or changed SQL at runtime. Blocks, query
parameters, escaping and time zones are still handled at runtime.
