import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { executionId } from './connector.mjs';

const pins = { workbench: '2cf8c7c071f964036e488eaa495fdf5cb10c6b87', atf: '17b133be4bf36b0ea77f5ad040bd7b1747a619ed' };
const repositoryId = 'cue-fixture';
const routeId = 'cue-fixture-route';
const ownerId = 'cue-fixture-owner';
const submitter = 'cue-fixture-submitter';
const userId = 'fixture-user';
const agentHost = 'cue-fixture.tail123.ts.net:18565';
const webhookUrl = 'https://cue-hook-fixture.invalid/event';
const secret = Buffer.alloc(32, 0x43).toString('base64url');
const digest = text => createHash('sha256').update(text).digest('hex');
const run = promisify(execFile);
export const resultText = 'CUE_FIXTURE_RESULT\n合成回执：保留 "原话" 😀。';

function pinned(env, head) {
  assert(process.env[env], `Set ${env} to a clean checkout of ${head}.`);
  const cwd = resolve(process.env[env]);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', 'HEAD'), head, `${env} revision`);
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', `${env} tracked files must match HEAD`);
  return cwd;
}

async function until(check, label) {
  const deadline = Date.now() + 10000;
  while (!await check()) {
    assert(Date.now() < deadline, label);
    await delay(25);
  }
}

export async function launchWorkbenchFixture({ dropReceipts = [], dropBeforeDispatch = false } = {}) {
  const source = pinned('CUE_WORKBENCH_SOURCE', pins.workbench);
  const atfSource = pinned('CUE_ATF_SOURCE', pins.atf);
  const load = path => import(pathToFileURL(join(source, 'src', path)).href);
  const [{ Workbench }, { createHttpServer }, { createAgentHttpServer }] = await Promise.all([
    load('workbench.mjs'), load('http.mjs'), load('agent-http.mjs'),
  ]);
  const root = await mkdtemp(join(tmpdir(), 'agentharbor-cue-'));
  const servers = [];
  let service;
  async function close() {
    for (const server of servers) {
      server.closeAllConnections();
      if (server.listening) await new Promise(resolveClose => server.close(resolveClose));
    }
    service?.close();
    await rm(root, { recursive: true, force: true });
  }
  async function listen(server) {
    servers.push(server);
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    return server.address().port;
  }
  try {
    const tokenFile = join(root, 'task-owner-token');
    const submitterTokenFile = join(root, 'submitter-token');
    const webhookTokenFile = join(root, 'webhook-secret');
    const token = `${userId}-synthetic-local-token`;
    await writeFile(tokenFile, token, { mode: 0o600 });
    await writeFile(submitterTokenFile, `${submitter}-synthetic-local-token`, { mode: 0o600 });
    await writeFile(webhookTokenFile, secret, { mode: 0o600 });
    const allowedHosts = [agentHost];
    service = new Workbench({ config: {
      repositoryId, atfSource, runtimeDir: join(root, 'workbench'), materials: [],
      principals: [userId, ownerId, submitter].map(id => ({
        id, role: id === userId ? 'user' : 'agent', tokenHash: digest(`${id}-synthetic-local-token`),
      })),
      routes: [{ id: routeId, principalId: ownerId, agentId: 'cue-fixture-agent', webhook: {
        webhookUrl, tokenFile: webhookTokenFile, agentEndpoint: `http://${agentHost}/agent`, capTtlSeconds: 300, authMode: 'body-secret',
      } }],
      agentHttp: { port: 0, allowedHosts, grants: [] },
      taskSubmitters: [{ principalId: submitter, userId, routeIds: [routeId],
        allowedActions: ['read_materials', 'post_message', 'submit_artifact'] }],
    } });
    const wakes = [];
    service.dispatch.webhookTransport = async (url, options) => {
      assert.equal(url.href, webhookUrl);
      assert.equal(options.method, 'POST');
      assert.equal(new Headers(options.headers).has('authorization'), false);
      const { schema, webhookSecret, event } = JSON.parse(options.body);
      assert.equal(schema, 'workbench.agent-wake-auth.v1');
      assert.equal(webhookSecret, secret);
      assert.equal(event.schema, 'workbench.agent-wake.v1');
      wakes.push(event);
      return new Response(null, { status: 202 });
    };

    const requests = [];
    const server = createHttpServer(service);
    const workbenchHandler = server.listeners('request')[0];
    const toDrop = new Set(dropReceipts);
    server.removeListener('request', workbenchHandler);
    server.on('request', (req, res) => {
      const entry = { method: req.method, path: req.url, key: req.headers['idempotency-key'] };
      requests.push(entry);
      const action = req.method !== 'POST' ? null : req.url === '/v1/tasks' ? 'create' : req.url.endsWith('/dispatch') ? 'dispatch' : null;
      if (action === 'dispatch' && dropBeforeDispatch) {
        entry.dropped = true;
        res.destroy();
        return;
      }
      if (toDrop.delete(action)) {
        res.end = () => {
          entry.status = res.statusCode;
          entry.dropped = true;
          res.destroy();
        };
      }
      return workbenchHandler(req, res);
    });

    const baseUrl = `http://127.0.0.1:${await listen(server)}`;
    const agent = createAgentHttpServer(service);
    const agentRequests = [];
    agent.prependListener('request', req => {
      const entry = { method: req.method, path: req.url };
      agentRequests.push(entry);
      if (req.method === 'POST') {
        const parts = [];
        req.on('data', chunk => parts.push(chunk));
        req.on('end', () => { entry.action = JSON.parse(Buffer.concat(parts)).action; });
      }
    });
    const agentPort = await listen(agent);
    const loopbackHost = `127.0.0.1:${agentPort}`;
    allowedHosts.push(loopbackHost);
    const config = { baseUrl, tokenFile, stateDir: join(root, 'connector-state'), repositoryId, routeId, ownerId, pollMs: 30, timeoutMs: 15000 };
    const configPath = join(root, 'connector.json');
    await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });

    function task(id) { return service.snapshot(id, userId); }
    function callback({ agentCapability }, action, args = {}) {
      return new Promise((resolveResponse, reject) => {
        const req = request({ hostname: '127.0.0.1', port: agentPort, path: '/agent', method: 'POST',
          signal: AbortSignal.timeout(5000), headers: { host: agentHost, authorization: `Bearer ${agentCapability}`, 'content-type': 'application/json' },
        }, async res => {
          try {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            const data = JSON.parse(Buffer.concat(chunks));
            assert.equal(res.statusCode, 200, `${action}: ${data.code ?? res.statusCode}`);
            resolveResponse(data);
          } catch (error) { reject(error); }
        });
        req.on('error', reject);
        req.end(JSON.stringify({ action, arguments: args }));
      });
    }
    async function accepted(before = 0) {
      await until(() => service.dispatch.all().length > before, 'Cue dispatch was not queued');
      await service.dispatch.tick();
      const wake = wakes[before];
      assert(wake, 'Cue substitute did not receive a wake');
      const acceptedTask = task(wake.taskId);
      assert.equal(acceptedTask.dispatch.state, 'accepted');
      assert.equal(acceptedTask.deliveryState, 'queued');
      assert.deepEqual(acceptedTask.artifacts, []);
      assert.deepEqual([acceptedTask.repositoryId, acceptedTask.owner, acceptedTask.deliveryId, acceptedTask.dispatch.id],
        [repositoryId, ownerId, wake.deliveryId, wake.dispatchId]);
      const path = `/v1/tasks/${wake.taskId}?repositoryId=${repositoryId}`;
      const baseline = requests.filter(entry => entry.path === path).length;
      await until(() => requests.filter(entry => entry.path === path).length > baseline, 'Cue connector did not poll the accepted dispatch');
      return wake;
    }
    function readResult(wake, inputDigest, body = resultText) {
      const execution = executionId(wake.dispatchId);
      const delivered = task(wake.taskId);
      assert.equal(delivered.state, 'delivered');
      assert.equal(delivered.dispatch.state, 'completed');
      assert.deepEqual(delivered.acceptances, []);
      assert.equal(delivered.artifacts.length, 1);
      const [artifact] = delivered.artifacts;
      assert.deepEqual([artifact.actor, artifact.deliveryId, artifact.dispatchId, artifact.executionId, artifact.contentDigest],
        [ownerId, wake.deliveryId, wake.dispatchId, execution, `sha256:${digest(body)}`]);
      const reference = service.reference(artifact.reference, userId);
      assert.equal(reference.body, body);
      return { taskId: wake.taskId, deliveryId: wake.deliveryId, dispatchId: wake.dispatchId, executionId: execution,
        artifactId: artifact.artifactId, artifactVersion: artifact.artifactVersion, contentDigest: artifact.contentDigest,
        inputDigest, reference: artifact.reference, userAcceptance: 'pending' };
    }
    async function complete(wake, inputText, body = resultText) {
      const sourceTask = await callback(wake, 'read_task');
      assert.equal(sourceTask.taskId, wake.taskId);
      assert.equal(sourceTask.deliveryId, wake.deliveryId);
      assert.equal(sourceTask.owner, ownerId);
      assert.equal(sourceTask.materialRefs.length, 1);
      const material = await callback(wake, 'read_material', { materialId: sourceTask.materialRefs[0] });
      assert.equal(material.body, inputText);
      assert.equal(material.contentDigest, `sha256:${digest(inputText)}`);
      const execution = executionId(wake.dispatchId);
      const claim = await callback(wake, 'claim_task', { expectedVersion: sourceTask.version, idempotencyKey: `${execution}-claim` });
      assert.equal(claim.state, 'completed');
      const result = await callback(wake, 'submit_result', { expectedVersion: claim.result.version,
        idempotencyKey: `${execution}-result`, summary: '合成回执', body });
      assert.equal(result.state, 'completed');
      return readResult(wake, material.contentDigest, body);
    }
    async function completeWithPython(wake, inputText) {
      const endpoint = `http://${loopbackHost}/agent`;
      const eventFile = join(root, 'cue-event.json');
      const stateDir = join(root, 'cue-client-state');
      const resultFile = join(root, 'cue-result.json');
      const discussion = 'CUE_DISCUSSION 讨论保留 "引号"。';
      await writeFile(eventFile, JSON.stringify({ ...wake, agentEndpoint: endpoint }), { mode: 0o600 });
      await writeFile(resultFile, JSON.stringify({ summary: 'CUE summary 合成回执', body: resultText, discussion }), { mode: 0o600 });
      const script = fileURLToPath(new URL('./cue_client.py', import.meta.url));
      async function client(command, extra = []) {
        try {
          const { stdout } = await run('python3', [script, command, '--event-file', eventFile, '--state-dir', stateDir,
            '--endpoint', endpoint, '--repository', repositoryId, ...extra], { timeout: 20000, env: { PATH: process.env.PATH } });
          assert(!stdout.includes(wake.agentCapability), 'client output exposed the event capability');
          return JSON.parse(stdout);
        } catch (error) {
          const status = String(error.stdout ?? '').replaceAll(wake.agentCapability, '[redacted]').trim();
          throw new Error(`Cue CLI ${command} failed${status ? `: ${status}` : ` (${error.message})`}`);
        }
      }
      const from = agentRequests.length;
      const prepared = await client('prepare');
      assert.equal(prepared.state, 'prepared');
      assert.equal(prepared.requestCount, 4);
      assert.equal(prepared.executionId, executionId(wake.dispatchId));
      assert.deepEqual([prepared.repositoryId, prepared.taskId, prepared.deliveryId, prepared.dispatchId],
        [repositoryId, wake.taskId, wake.deliveryId, wake.dispatchId]);
      const inputDigest = `sha256:${digest(inputText)}`;
      assert.deepEqual(prepared.materials, [{ id: task(wake.taskId).materialRefs[0], body: inputText, contentDigest: inputDigest, kind: 'text' }]);
      const submitted = await client('submit', ['--result-file', resultFile]);
      assert.equal(submitted.state, 'completed');
      assert.equal(submitted.requestCount, 7);
      const result = readResult(wake, inputDigest);
      assert.deepEqual([submitted.executionId, submitted.result.artifactId, submitted.result.artifactVersion, submitted.result.contentDigest],
        [result.executionId, result.artifactId, result.artifactVersion, result.contentDigest]);
      assert.deepEqual(task(wake.taskId).messages.map(message => [message.kind, message.actor, message.body]), [['discussion', ownerId, discussion]]);
      const calls = agentRequests.slice(from).map(request => request.action ?? request.method);
      assert.deepEqual(calls, ['GET', 'get_request', 'claim_task', 'read_material', 'GET', 'post_message', 'submit_result']);
      assert.deepEqual(await client('prepare'), submitted);
      assert.deepEqual(await client('submit', ['--result-file', resultFile]), submitted);
      assert.equal(agentRequests.length - from, 7);
      return { ...result, cueClient: { prepared: prepared.requestCount, submitted: submitted.requestCount,
        actions: calls, duplicateRequests: 0, duplicateWrites: 0 } };
    }

    return { config, configPath, submitterTokenFile, pins, close, requests, accepted, complete, completeWithPython, wakeCount: () => wakes.length,
      taskCount: () => service.atf.all().length, dispatchCount: () => service.dispatch.all().length, tick: () => service.dispatch.tick() };
  } catch (error) {
    await close();
    throw error;
  }
}

export function assertRecoveredReceipts(requests, actions) {
  for (const action of actions) {
    const writes = requests.filter(entry => entry.method === 'POST' && (action === 'create' ? entry.path === '/v1/tasks' : entry.path.endsWith('/dispatch')));
    assert.equal(writes.length, 1, `${action} write count`);
    const [original] = writes;
    assert.match(original.key, new RegExp(`^[a-f0-9-]+-${action}$`));
    assert.equal(original.dropped, true);
    assert.deepEqual(requests.filter(entry => entry.method === 'GET' && entry.path.endsWith(`?action=${action}`)).map(entry => entry.path),
      [`/v1/requests/${original.key}?action=${action}`]);
  }
}
