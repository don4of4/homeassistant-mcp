// End-to-end smoke test for the built server (dist/), run with `npm run test:smoke`.
// Starts a fake Home Assistant (REST + WebSocket) on localhost, spawns the server with dummy
// credentials, and exercises every MCP tool over stdio and over POST /mcp.
// It never contacts a real Home Assistant.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const HASS_TOKEN = 'dummy-hass-token';
const MCP_API_KEY = 'dummy-mcp-key';
const states = [
    { entity_id: 'light.desk', state: 'on', attributes: { friendly_name: 'Desk' } },
    { entity_id: 'scene.movie', state: 'scening', attributes: { friendly_name: 'Movie' } },
    { entity_id: 'automation.night', state: 'on', attributes: { friendly_name: 'Night', last_triggered: null } },
];
const automation = { alias: 'Night', trigger: [], action: [] };

const calls = [];
const hass = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const path = req.url.split('?')[0];
    calls.push({ method: req.method, path, body: raw ? JSON.parse(raw) : undefined, auth: req.headers.authorization });
    let body = {};
    if (path === '/api/config') body = { version: '2026.12.2' };
    else if (path === '/api/services') body = [{ domain: 'light', services: { turn_on: { name: 'Turn on', description: '', fields: {} } } }];
    else if (path === '/api/states') body = states;
    else if (path.startsWith('/api/history/period/')) body = [[states[0]]];
    else if (path === '/api/hassio/store') body = { data: { addons: [{ name: 'Editor', slug: 'editor' }] } };
    else if (path.startsWith('/api/hassio/addons/')) body = { data: { name: 'Editor', slug: 'editor' } };
    else if (path === '/api/hacs/repositories') body = { repositories: [{ name: 'card' }] };
    else if (path.startsWith('/api/config/automation/config/')) body = req.method === 'GET' ? automation : { result: 'ok' };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(body));
});
const sockets = new WebSocketServer({ server: hass, path: '/api/websocket' });
sockets.on('connection', socket => {
    socket.send(JSON.stringify({ type: 'auth_required', ha_version: '2026.12.2' }));
    socket.on('message', data => {
        const message = JSON.parse(String(data));
        if (message.type === 'auth') socket.send(JSON.stringify({ type: 'auth_ok', ha_version: '2026.12.2' }));
        else if (message.type === 'ping') socket.send(JSON.stringify({ id: message.id, type: 'pong' }));
        else socket.send(JSON.stringify({ id: message.id, type: 'result', success: true, result: [] }));
    });
});
const listen = server => new Promise(done => server.listen(0, '127.0.0.1', () => done(server.address().port)));
const hassPort = await listen(hass);
const probe = createServer();
const port = await listen(probe);
await new Promise(done => probe.close(done));

const hassUrl = `http://127.0.0.1:${hassPort}`;
const child = spawn(process.execPath, [fileURLToPath(new URL('../../dist/src/index.js', import.meta.url))], {
    env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        HASS_HOST: hassUrl,
        HASS_BASE_URL: hassUrl,
        HASS_SOCKET_URL: `ws://127.0.0.1:${hassPort}/api/websocket`,
        HASS_TOKEN,
        MCP_API_KEY,
        PORT: String(port),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
});
let log = '';
child.stderr.on('data', data => { log += data; });
const pending = new Map();
createInterface({ input: child.stdout }).on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { log += `${line}\n`; return; }
    pending.get(message.id)?.(message);
});

let nextId = 1;
const withTimeout = (promise, what) => {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out: ${what}`)), 20000); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};
const stdio = (method, params) => {
    const id = nextId++;
    const reply = new Promise(done => pending.set(id, done));
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return withTimeout(reply, `stdio ${method}`);
};
const http = async (method, params, key = MCP_API_KEY) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
    });
    return { status: response.status, ...(await response.json()) };
};

// Tool calls and the Home Assistant request each one must produce.
const cases = [
    ['list_devices', {}, 'GET /api/states', r => assert.equal(r.devices.light.length, 1)],
    ['control', { command: 'turn_on', entity_id: 'light.desk', brightness: 10, rgb_color: [1, 2, 3] }, 'POST /api/services/light/turn_on'],
    ['get_history', { entity_id: 'light.desk', start_time: '2026-01-01T00:00:00Z' }, 'GET /api/history/period/2026-01-01T00:00:00.000Z', r => assert.equal(r.history.length, 1)],
    ['scene', { action: 'list' }, 'GET /api/states', r => assert.equal(r.scenes[0].name, 'Movie')],
    ['notify', { message: 'hi', data: { tag: 'x' } }, 'POST /api/services/notify/notify'],
    ['automation', { action: 'list' }, 'GET /api/states', r => assert.equal(r.automations[0].name, 'Night')],
    ['addon', { action: 'list' }, 'GET /api/hassio/store', r => assert.equal(r.addons[0].slug, 'editor')],
    ['package', { action: 'list', category: 'integration' }, 'GET /api/hacs/repositories', r => assert.equal(r.packages.length, 1)],
    ['automation_config', { action: 'create', config: automation }, 'POST /api/config/automation/config/night', r => assert.equal(r.automation_id, 'night')],
];

const failures = [];
const check = async (name, run) => {
    try { await run(); console.log(`ok   ${name}`); }
    catch (error) { failures.push(name); console.log(`FAIL ${name}: ${error.message}`); }
};
const callTool = async (send, name, args) => {
    const reply = await send('tools/call', { name, arguments: args });
    assert.ok(reply.result, `no result: ${JSON.stringify(reply.error)}`);
    return JSON.parse(reply.result.content[0].text);
};

try {
    await check('initialize (stdio)', async () => {
        const reply = await stdio('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
        assert.equal(reply.result.serverInfo.name, 'home-assistant');
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    });
    for (let attempt = 0; ; attempt++) {
        const up = await fetch(`http://127.0.0.1:${port}/health`).then(r => r.ok, () => false);
        if (up) break;
        if (attempt > 100) throw new Error('HTTP server did not start');
        await new Promise(done => setTimeout(done, 100));
    }

    for (const [transport, send] of [['stdio', stdio], ['http', http]]) {
        await check(`tools/list schemas (${transport})`, async () => {
            const { tools } = (await send('tools/list', {})).result;
            assert.equal(tools.length, 11);
            const schema = Object.fromEntries(tools.map(tool => [tool.name, tool.inputSchema]));
            for (const tool of tools) assert.equal(tool.inputSchema.type, 'object', tool.name);
            assert.deepEqual(schema.control.required, ['command', 'entity_id']);
            assert.ok(schema.control.properties.command.enum.includes('set_hvac_mode'));
            assert.equal(schema.control.properties.brightness.maximum, 255);
            assert.equal(schema.control.properties.entity_id.description, 'The entity ID to control');
            assert.deepEqual(schema.automation_config.properties.config.required, ['alias', 'trigger', 'action']);
        });
        for (const [name, args, request, verify] of cases) {
            await check(`${name} (${transport})`, async () => {
                calls.length = 0;
                const result = await callTool(send, name, args);
                assert.equal(result.success, true, result.message);
                assert.deepEqual(calls.map(call => `${call.method} ${call.path}`), [request]);
                assert.equal(calls[0].auth, `Bearer ${HASS_TOKEN}`);
                if (name === 'control') assert.deepEqual(calls[0].body, { entity_id: 'light.desk', brightness: 10, rgb_color: [1, 2, 3] });
                verify?.(result);
            });
        }
        await check(`subscribe_events (${transport})`, async () => {
            const result = await callTool(send, 'subscribe_events', { token: MCP_API_KEY, domain: 'light' });
            assert.match(result.body, /"status":"connected"/);
            // The id comes from uuid v4.
            assert.match(result.body, /"id":"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"/);
        });
        await check(`get_sse_stats (${transport})`, async () => {
            const result = await callTool(send, 'get_sse_stats', { token: HASS_TOKEN });
            assert.equal(result.success, true, result.message);
            assert.ok(result.statistics);
        });
    }

    await check('invalid arguments are rejected (stdio)', async () => {
        calls.length = 0;
        const reply = await stdio('tools/call', { name: 'control', arguments: { command: 'explode', entity_id: 'light.desk' } });
        assert.ok(reply.error || reply.result.isError);
        assert.equal(calls.length, 0);
    });
    await check('unknown tool is rejected (stdio)', async () => {
        assert.ok((await stdio('tools/call', { name: 'nope', arguments: {} })).error);
    });
    await check('wrong API key is rejected (http)', async () => {
        assert.equal((await http('tools/list', {}, 'wrong')).status, 401);
    });
} catch (error) {
    failures.push(error.message);
    console.error(error);
} finally {
    child.kill();
    sockets.close();
    hass.closeAllConnections();
    hass.close();
}
if (failures.length) {
    console.error(`\n${failures.length} failed. Server log:\n${log}`);
    process.exit(1);
}
console.log('\nAll smoke checks passed.');
process.exit(0);
