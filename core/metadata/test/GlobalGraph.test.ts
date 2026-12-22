import { GlobalGraph } from '../src/model/graph/GlobalGraph';
import { AccessLevel, SingletonProto } from '@eggjs/core-decorator';
import path from 'node:path';
import { RootProto } from './fixtures/modules/app-graph-modules/root/Root';
import { UsedProto } from './fixtures/modules/app-graph-modules/used/Used';
import { UnusedProto } from './fixtures/modules/app-graph-modules/unused/Unused';
import assert from 'node:assert';
import { App } from './fixtures/modules/app-multi-inject-multi/app/modules/app/App';
import { App2 } from './fixtures/modules/app-multi-inject-multi/app/modules/app2/App';
import { BizManager } from './fixtures/modules/app-multi-inject-multi/app/modules/bar/BizManager';
import { Secret } from './fixtures/modules/app-multi-inject-multi/app/modules/foo/Secret';
import { TestLoader } from './fixtures/TestLoader';
import { buildModuleNode } from './fixtures/LoaderUtil';

describe('test/LoadUnit/GlobalGraph.test.ts', () => {
  const fixture = (dir: string) => path.join(__dirname, 'fixtures/modules/app-graph-modules', dir);

  it('only checks same-name candidates while building injection edges', () => {
    const graph = new GlobalGraph({ strict: true });
    const root = buildModuleNode(fixture('root'), [ RootProto ], []);
    const used = buildModuleNode(fixture('used'), [ UsedProto ], []);
    const unused = buildModuleNode(fixture('unused'), [ UnusedProto ], []);
    graph.addModuleNode(root);
    graph.addModuleNode(used);
    graph.addModuleNode(unused);
    unused.protos[0].val.selectProto = () => assert.fail('unrelated candidate');
    graph.build();
    const proto = root.protos[0].val.proto;
    assert.equal(graph.findInjectProto(proto, proto.injectObjects[0]), used.protos[0].val.proto);
  });

  it('keeps same-name candidates and checks their module visibility in either order', () => {
    @SingletonProto({ name: 'usedProto', accessLevel: AccessLevel.PRIVATE })
    class PrivateProto {}

    for (const privateFirst of [ true, false ]) {
      const graph = new GlobalGraph({ strict: true });
      const root = buildModuleNode(fixture('root'), [ RootProto ], []);
      const used = buildModuleNode(fixture('used'), [ UsedProto ], []);
      const hidden = buildModuleNode(fixture('unused'), [ PrivateProto ], []);
      graph.addModuleNode(root);
      graph.addModuleNode(privateFirst ? hidden : used);
      graph.addModuleNode(privateFirst ? used : hidden);
      graph.build();
      const proto = root.protos[0].val.proto;
      assert.equal(graph.findInjectProto(proto, proto.injectObjects[0]), used.protos[0].val.proto);
    }
  });

  it('sees late registrations in build hooks and after a failed build', () => {
    for (const strict of [ true, false ]) {
      const graph = new GlobalGraph({ strict });
      const root = buildModuleNode(fixture('root'), [ RootProto ], []);
      const used = buildModuleNode(fixture('used'), [ UsedProto ], []);
      graph.addModuleNode(root);
      const addAndFind = () => {
        graph.addModuleNode(used);
        const proto = root.protos[0].val.proto;
        assert.equal(graph.findDependencyProtoNode(proto, proto.injectObjects[0]), used.protos[0]);
      };
      if (strict) {
        assert.throws(() => graph.build(), /usedProto/);
        addAndFind();
      } else {
        graph.registerBuildHook(addAndFind);
        graph.build();
      }
    }
  });

  it('optional module dep should work', () => {
    const graph = new GlobalGraph();
    graph.addModuleNode(buildModuleNode(
      path.join(__dirname, './fixtures/modules/app-graph-modules/root'),
      [ RootProto ],
      [],
    ));
    graph.addModuleNode(buildModuleNode(
      path.join(__dirname, './fixtures/modules/app-graph-modules/used'),
      [ UsedProto ],
      [],
      true,
    ));

    graph.addModuleNode(buildModuleNode(
      path.join(__dirname, './fixtures/modules/app-graph-modules/unused'),
      [ UnusedProto ],
      [],
      true,
    ));

    graph.build();
    graph.sort();
    assert(graph.moduleConfigList.length === 2);
  });

  it('multi instance inject multi instance should work', () => {
    const graph = new GlobalGraph();
    const multiInstanceClazzList = [{
      clazz: BizManager,
      unitPath: path.join(__dirname, './fixtures/modules/app-multi-inject-multi/app/modules/bar'),
      moduleName: 'bar',
    }, {
      clazz: Secret,
      unitPath: path.join(__dirname, './fixtures/modules/app-multi-inject-multi/app/modules/foo'),
      moduleName: 'foo',
    }];
    graph.addModuleNode(buildModuleNode(
      path.join(__dirname, './fixtures/modules/app-multi-inject-multi/app/modules/app'),
      [ App ],
      multiInstanceClazzList,
    ));
    graph.addModuleNode(buildModuleNode(
      path.join(__dirname, './fixtures/modules/app-multi-inject-multi/app/modules/app2'),
      [ App2 ],
      multiInstanceClazzList,
    ));
    graph.addModuleNode(buildModuleNode(
      path.join(__dirname, './fixtures/modules/app-multi-inject-multi/app/modules/bar'),
      [],
      multiInstanceClazzList,
    ));
    graph.addModuleNode(buildModuleNode(
      path.join(__dirname, './fixtures/modules/app-multi-inject-multi/app/modules/foo'),
      [],
      multiInstanceClazzList,
    ));

    graph.build();
    graph.sort();
    assert.deepStrictEqual(graph.moduleConfigList.map(t => t.name), [
      'app',
      'app2',
      'bar',
      'foo',
    ]);
  });

  it('should sort extends class success', () => {
    const graph = new GlobalGraph();
    const moduleDir = path.join(__dirname, './fixtures/modules/extends-module');
    const loader = new TestLoader(moduleDir);
    const clazzList = loader.load();
    graph.addModuleNode(buildModuleNode(
      moduleDir,
      clazzList,
      [],
    ));
    graph.build();
    graph.sort();
    const moduleProtoDescriptors = graph.moduleProtoDescriptorMap.get('extendsModule');
    assert(moduleProtoDescriptors);
    assert.deepStrictEqual(moduleProtoDescriptors!.map(t => t.name), [
      'logger',
      'base',
      'foo',
    ]);
  });

  it('should sort constructor extends class success', () => {
    const graph = new GlobalGraph();
    const moduleDir = path.join(__dirname, './fixtures/modules/extends-constructor-module');
    const loader = new TestLoader(moduleDir);
    const clazzList = loader.load();
    graph.addModuleNode(buildModuleNode(
      moduleDir,
      clazzList,
      [],
    ));
    graph.build();
    graph.sort();
    const moduleProtoDescriptors = graph.moduleProtoDescriptorMap.get('extendsModule');
    assert.deepStrictEqual(moduleProtoDescriptors!.map(t => t.name), [
      'logger',
      'bar',
      'constructorBase',
      'fooConstructor',
      'fooConstructorLogger',
    ]);
  });
});
