import mm from 'egg-mock';
import path from 'path';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { CallToolResultSchema, ListToolsResultSchema, LoggingMessageNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolRequest, ListToolsRequest } from '@modelcontextprotocol/sdk/types.js';
import assert from 'assert';
import { fetch } from 'urllib';
import { Client as HttpClient } from 'undici';

async function listTools(client: Client) {
  const toolsRequest: ListToolsRequest = {
    method: 'tools/list',
    params: {},
  };
  const toolsResult = await client.request(toolsRequest, ListToolsResultSchema);

  const tools: { name: string; description?: string; }[] = [];
  for (const tool of toolsResult.tools) {
    tools.push({
      name: tool.name,
      description: tool.description,
    });
  }
  return tools;
}
async function startNotificationTool(client: Client) {
  // Call the notification tool using reasonable defaults
  const request: CallToolRequest = {
    method: 'tools/call',
    params: {
      name: 'start-notification-stream',
      arguments: {
        interval: 1000, // 1 second between notifications
        count: 5, // Send 5 notifications
      },
    },
  };
  const result = await client.request(request, CallToolResultSchema);

  const notifications: { text: string }[] = [];

  result.content.forEach(item => {
    if (item.type === 'text') {
      notifications.push({
        text: item.text,
      });
    } else {
      notifications.push({
        text: (item as any).data!.toString(),
      });
    }
  });
  return notifications;
}


describe('plugin/mcp-proxy/test/proxy.test.ts', () => {

  if (parseInt(process.version.slice(1, 3)) > 17) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
    let app;

    after(async () => {
      await app.close();
    });

    afterEach(() => {
      // mm.restore();
    });

    before(async () => {
      mm(process.env, 'EGG_TYPESCRIPT', true);
      mm(process, 'cwd', () => {
        return path.join(__dirname, '..');
      });
      app = mm.cluster({
        baseDir: path.join(__dirname, 'fixtures/apps/mcp-proxy'),
        framework: path.dirname(require.resolve('egg')),
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore
        workers: 3,
        sticky: false,
        opt: {
          env: {
            ...process.env,
            NODE_OPTIONS: '--require ts-node/register tsconfig-paths/register',
          },
        },
      });
      await app.ready();
    });

    after(() => {
      return app.close();
    });

    it('should configure cluster client connect timeout', async () => {
      const response = await app.httpRequest()
        .get('/cluster-options')
        .expect(200);
      assert.deepEqual(response.body, {
        proxyConnectTimeout: 30000,
        usesAppClusterPort: true,
      });
    });

    it('forwards a stateful stream session across workers', async () => {
      const endpoint = new URL(app.httpRequest().post('/stream').url);
      const connections: HttpClient[] = [];
      // Each connection stays on one Egg worker. Select other workers explicitly so
      // socket reuse cannot accidentally exercise only the local transport.
      async function connectWorker(exclude?: string) {
        for (let i = 0; i < 12; i++) {
          const client = new HttpClient(endpoint.origin);
          connections.push(client);
          const pid = await client.request({ method: 'GET', path: '/cluster-options' });
          await pid.body.dump();
          const worker = pid.headers['x-worker-pid'];
          assert(typeof worker === 'string');
          if (worker !== exclude) return { client, worker };
        }
        throw new Error('Could not connect to a second Egg worker');
      }
      const headers = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
      const post = (client: HttpClient, message: object, session?: string, extra = {}) => client.request({
        method: 'POST', path: endpoint.pathname, headersTimeout: 3000,
        headers: { ...headers, ...(session && { 'mcp-session-id': session }), ...extra },
        body: JSON.stringify({ jsonrpc: '2.0', ...message }),
      });
      try {
        const owner = await connectWorker();
        const proxy = await connectWorker(owner.worker);
        const events = await connectWorker(owner.worker);
        const init = await post(owner.client, { method: 'initialize', id: 1, params: {
          protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'cluster-test', version: '1' },
        } });
        assert.equal(init.statusCode, 200);
        await init.body.dump();
        const session = init.headers['mcp-session-id'];
        assert(typeof session === 'string');
        const ack = await post(proxy.client, { method: 'notifications/initialized' }, session);
        assert.equal(ack.statusCode, 202);
        assert.equal(ack.headers['content-type'], undefined);
        assert.equal(await ack.body.text(), '');

        const message = JSON.stringify({ jsonrpc: '2.0', id: '工具', method: 'tools/list' });
        const encodedPost = (client: HttpClient, extra = {}) => client.request({
          method: 'POST', path: endpoint.pathname,
          headers: { ...headers, 'content-type': 'application/json; charset=utf-16le', 'mcp-session-id': session, ...extra },
          body: Buffer.from(message, 'utf16le'),
        });
        const direct = await encodedPost(owner.client);
        await direct.body.dump();
        for (const extra of [{}, { 'x-test-read-body': '1' }]) {
          const forwarded = await encodedPost(proxy.client, extra);
          await forwarded.body.dump();
          assert.equal(forwarded.statusCode, direct.statusCode);
          assert.equal(decodeURIComponent(String(forwarded.headers['mcp-proxy-arg'])), message);
        }

        const stream = await events.client.request({
          method: 'GET', path: endpoint.pathname, headersTimeout: 3000,
          headers: { accept: 'text/event-stream', 'mcp-session-id': session },
        });
        assert.equal(stream.statusCode, 200);
        assert.equal(stream.headers['x-worker-pid'], events.worker);
        assert.equal(stream.headers['mcp-session-id'], session);

        const list = await post(proxy.client, { id: 2, method: 'tools/list' }, session, { 'x-test-read-body': '1' });
        assert.equal(list.statusCode, 200);
        assert.equal(list.headers['x-worker-pid'], proxy.worker);
        assert.match(await list.body.text(), /start-notification-stream/);

        const closed = await proxy.client.request({
          method: 'DELETE', path: endpoint.pathname, headersTimeout: 3000,
          headers: { 'mcp-session-id': session, 'content-type': 'text/plain' },
        });
        assert.equal(closed.statusCode, 200);
        await closed.body.dump();
        await stream.body.dump();
      } finally {
        await Promise.all(connections.map(client => client.destroy()));
      }
    });

    it('sse should work', async () => {
      const sseClient = new Client({
        name: 'sse-demo-client',
        version: '1.0.0',
      });
      const baseUrl = await app.httpRequest()
        .get('/init').url;
      const sseTransport = new SSEClientTransport(new URL(baseUrl));
      const sseNotifications: { level: string, data: string }[] = [];
      sseClient.setNotificationHandler(LoggingMessageNotificationSchema, notification => {
        sseNotifications.push({ level: notification.params.level, data: notification.params.data as string });
      });
      await sseClient.connect(sseTransport);
      const tools = await listTools(sseClient);
      const notificationResp = await startNotificationTool(sseClient);
      await new Promise(resolve => setTimeout(resolve, 5000));
      await sseTransport.close();
      assert.deepEqual(tools, [
        {
          name: 'start-notification-stream',
          description: 'Starts sending periodic notifications for testing resumability',
        },
      ]);
      assert.deepEqual(notificationResp, [{ text: 'Started sending periodic notifications every 1000ms' }]);
      assert.deepEqual(sseNotifications, [
        { level: 'info', data: 'Periodic notification #1' },
        { level: 'info', data: 'Periodic notification #2' },
        { level: 'info', data: 'Periodic notification #3' },
        { level: 'info', data: 'Periodic notification #4' },
        { level: 'info', data: 'Periodic notification #5' },
      ]);
    });

    it('streamable should work', async () => {
      const streamableClient = new Client({
        name: 'streamable-demo-client',
        version: '1.0.0',
      });
      const baseUrl = await app.httpRequest()
        .post('/stream').url;
      const streamableTransport = new StreamableHTTPClientTransport(new URL(baseUrl), {
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore
        fetch: async (...args) => {
          // eslint-disable-next-line @typescript-eslint/ban-ts-comment
          // @ts-ignore
          const res = await fetch(...args);
          assert.deepEqual(res.headers.has('content-length'), !res.headers.has('transfer-encoding'));
          return res;
        },
      });
      const streamableNotifications: { level: string, data: string }[] = [];
      streamableClient.setNotificationHandler(LoggingMessageNotificationSchema, notification => {
        streamableNotifications.push({ level: notification.params.level, data: notification.params.data as string });
      });
      await streamableClient.connect(streamableTransport);
      const tools = await listTools(streamableClient);
      const notificationResp = await startNotificationTool(streamableClient);
      await new Promise(resolve => setTimeout(resolve, 5000));
      await streamableTransport.terminateSession();
      await streamableClient.close();
      assert.deepEqual(tools, [
        {
          name: 'start-notification-stream',
          description: 'Starts sending periodic notifications for testing resumability',
        },
      ]);
      assert.deepEqual(notificationResp, [{ text: 'Started sending periodic notifications every 1000ms' }]);
      assert.deepEqual(streamableNotifications, [
        { level: 'info', data: 'Periodic notification #1' },
        { level: 'info', data: 'Periodic notification #2' },
        { level: 'info', data: 'Periodic notification #3' },
        { level: 'info', data: 'Periodic notification #4' },
        { level: 'info', data: 'Periodic notification #5' },
      ]);
    });
  }
});
