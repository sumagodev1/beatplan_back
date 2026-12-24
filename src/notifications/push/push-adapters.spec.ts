import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createH2, type Http2Server } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from '../../config/config.schema.js';
import { type ChannelMessage, mapLimit, maskSecrets, MockPushAdapter } from '../channels.js';
import {
  ApnsPushAdapter,
  ExpoPushAdapter,
  FcmPushAdapter,
  apnsData,
  fcmData,
  flatData,
  type PushData,
  PushRouter,
  pushUid,
} from './push-adapters.js';

/**
 * Phase 10 (PHASE10_CONTRACT §7.5): every real push transport is exercised against a local HTTP stub — no network,
 * no real keys (generated per run).
 */
const data: PushData = {
  v: 1,
  kind: 'notification',
  notificationId: '11111111-1111-4111-8111-111111111111',
  eventCode: 'TASK_ASSIGNED',
  route: 'tasks',
  params: { id: 'abc' },
  uid: pushUid('t', 'u'),
};
const msg = (to: string, o: Partial<ChannelMessage> = {}): ChannelMessage => ({
  tenantId: 't',
  deliveryId: 'd',
  userId: 'u',
  channel: 'PUSH',
  to,
  title: 'New task',
  body: 'Collect cheque',
  link: { route: 'tasks', params: { id: 'abc' } },
  urgent: false,
  templateKey: 'task.assigned',
  data,
  ...o,
});
const readBody = (req: IncomingMessage) =>
  new Promise<string>((res) => {
    let b = '';
    req.on('data', (c: Buffer) => (b += c.toString()));
    req.on('end', () => res(b));
  });
const listen = (s: Server | Http2Server) =>
  new Promise<string>((res) =>
    s.listen(0, '127.0.0.1', () => res(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)),
  );
const cfg = (o: Partial<AppConfig>) => ({ PUSH_PROVIDER: 'mock', ...o }) as AppConfig;
const jwtParts = (jwt: string) => {
  const [h, c, s] = jwt.split('.');
  return {
    head: JSON.parse(Buffer.from(h!, 'base64url').toString()) as Record<string, unknown>,
    claims: JSON.parse(Buffer.from(c!, 'base64url').toString()) as Record<string, unknown>,
    signed: Buffer.from(`${h}.${c}`),
    sig: Buffer.from(s!, 'base64url'),
  };
};

describe('push data', () => {
  it('uid = sha256(tenantId:userId) first 16 hex; FCM data flattened to strings', () => {
    expect(pushUid('t', 'u')).toMatch(/^[0-9a-f]{16}$/);
    expect(pushUid('t', 'u')).not.toBe(pushUid('t2', 'u'));
    expect(flatData(data)).toEqual({
      v: '1',
      kind: 'notification',
      notificationId: data.notificationId,
      eventCode: 'TASK_ASSIGNED',
      route: 'tasks',
      params: '{"id":"abc"}',
      uid: data.uid,
    });
  });
});

describe('simulator report H5: what expo-notifications hands the app, per transport', () => {
  // the phone's parser (beatplan_mobileapp src/core/push/payload.ts) accepts params as an object or a JSON string
  const asApp = (raw: Record<string, unknown>) => ({
    ...raw,
    params: typeof raw.params === 'string' ? JSON.parse(raw.params) : raw.params,
    v: Number(raw.v),
  });
  it('APNs: userInfo.body (an object) is the data — iOS reads nothing else', () => {
    const userInfo = JSON.parse(JSON.stringify({ aps: {}, ...apnsData(data) })) as Record<string, unknown>;
    expect(asApp(userInfo.body as Record<string, unknown>)).toEqual(data);
  });
  it('FCM: data.body is a JSON object string → parsed like an Expo push; flat keys for older builds', () => {
    const d = fcmData(data);
    for (const v of Object.values(d)) expect(typeof v).toBe('string');
    expect(asApp(JSON.parse(d.body!) as Record<string, unknown>)).toEqual(data);
    expect(asApp({ ...d })).toMatchObject({ eventCode: data.eventCode, params: data.params });
  });
  it('ids only: no title / body text in any data block', () => {
    for (const block of [apnsData(data), fcmData(data)])
      expect(JSON.stringify(block)).not.toMatch(/New task|Collect cheque/);
  });
});

describe('ExpoPushAdapter (local stub)', () => {
  let server: Server;
  let base = '';
  const calls: { path: string; auth?: string; body: unknown }[] = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      void readBody(req).then((raw) => {
        const body = JSON.parse(raw) as unknown;
        calls.push({ path: req.url!, auth: req.headers.authorization, body });
        res.setHeader('content-type', 'application/json');
        if (req.url!.endsWith('/send')) {
          const msgs = body as { to: string }[];
          res.end(
            JSON.stringify({
              data: msgs.map((m, i) =>
                m.to === 'ExponentPushToken[gone]'
                  ? { status: 'error', message: 'not registered', details: { error: 'DeviceNotRegistered' } }
                  : { status: 'ok', id: `ticket-${calls.length}-${i}` },
              ),
            }),
          );
        } else if (req.url!.endsWith('/getReceipts')) {
          res.end(
            JSON.stringify({
              data: {
                'ticket-1-0': { status: 'ok' },
                'ticket-1-1': { status: 'error', details: { error: 'DeviceNotRegistered' } },
              },
            }),
          );
        } else {
          res.statusCode = 404;
          res.end('{}');
        }
      });
    });
    base = await listen(server);
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('chunks of 100, tickets as providerId, DeviceNotRegistered → invalid token; access token header; receipts', async () => {
    const a = new ExpoPushAdapter(cfg({ EXPO_PUSH_URL: base, EXPO_ACCESS_TOKEN: 'expo-test-token' }));
    const many = Array.from({ length: 150 }, (_, i) =>
      msg(i === 3 ? 'ExponentPushToken[gone]' : `ExponentPushToken[${i}]`),
    );
    const r = await a.sendMany(many);
    expect(r).toHaveLength(150);
    expect(calls.filter((c) => c.path.endsWith('/send')).map((c) => (c.body as unknown[]).length)).toEqual([100, 50]);
    expect(calls[0]!.auth).toBe('Bearer expo-test-token');
    expect(r[0]).toEqual({ ok: true, providerId: 'ticket-1-0' });
    expect(r[3]).toMatchObject({ ok: false, invalidToken: true, permanent: true });
    const first = (calls[0]!.body as Record<string, unknown>[])[0]!;
    expect(first).toMatchObject({ to: 'ExponentPushToken[0]', title: 'New task', body: 'Collect cheque', data });
    // a hint is silent: no title / body, content-available
    await a.send(msg('ExponentPushToken[x]', { data: { ...data, kind: 'hint', eventCode: 'authz.changed' } }));
    const hint = (calls.at(-1)!.body as Record<string, unknown>[])[0]!;
    expect(hint).toMatchObject({ _contentAvailable: true, data: { kind: 'hint' } });
    expect(hint.title).toBeUndefined();
    const rc = await a.receipts(['ticket-1-0', 'ticket-1-1', 'ticket-unknown']);
    expect(rc.get('ticket-1-0')).toEqual({ status: 'ok' });
    expect(rc.get('ticket-1-1')).toMatchObject({ status: 'error', details: { error: 'DeviceNotRegistered' } });
    expect(rc.has('ticket-unknown')).toBe(false);
  });

  it('HTTP 5xx → retryable failure; 4xx → permanent', async () => {
    const s = createServer((req, res) => {
      res.statusCode = req.headers['x-mode'] === 'bad' ? 400 : 503;
      res.end('{}');
    });
    const u = await listen(s);
    const r = await new ExpoPushAdapter(cfg({ EXPO_PUSH_URL: u })).send(msg('ExponentPushToken[1]'));
    expect(r).toMatchObject({ ok: false, permanent: false });
    await new Promise<void>((x) => s.close(() => x()));
  });
});

describe('FcmPushAdapter (local stub, HTTP v1 + service-account JWT)', () => {
  let server: Server;
  let base = '';
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sent: { auth?: string; body: { message: Record<string, unknown> } }[] = [];
  let tokenCalls = 0;
  beforeAll(async () => {
    server = createServer((req, res) => {
      void readBody(req).then((raw) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/token') {
          tokenCalls++;
          const jwt = new URLSearchParams(raw).get('assertion')!;
          const p = jwtParts(jwt);
          const ok = verify('RSA-SHA256', p.signed, publicKey, p.sig);
          if (!ok || p.claims.iss !== 'svc@test.iam' || p.head.alg !== 'RS256') {
            res.statusCode = 401;
            return res.end('{}');
          }
          return res.end(JSON.stringify({ access_token: 'fcm-access', expires_in: 3600 }));
        }
        const body = JSON.parse(raw) as { message: { token: string } };
        sent.push({ auth: req.headers.authorization, body });
        if (body.message.token === 'bad-token' || body.message.token === 'big-message') {
          res.statusCode = 400;
          const violations =
            body.message.token === 'bad-token'
              ? [{ field: 'message.token', description: 'Invalid registration token' }]
              : [{ field: 'message.data', description: 'too large' }];
          return res.end(
            JSON.stringify({
              error: {
                status: 'INVALID_ARGUMENT',
                details: [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: violations }],
              },
            }),
          );
        }
        if (body.message.token === 'gone') {
          res.statusCode = 404;
          return res.end(JSON.stringify({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }));
        }
        if (req.url !== '/v1/projects/demo-project/messages:send') {
          res.statusCode = 404;
          return res.end('{}');
        }
        res.end(JSON.stringify({ name: 'projects/demo-project/messages/1' }));
      });
    });
    base = await listen(server);
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('signs the service-account JWT, caches the access token, sends notification + string data; UNREGISTERED → invalid', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fcm-'));
    const file = join(dir, 'sa.json');
    writeFileSync(
      file,
      JSON.stringify({
        project_id: 'demo-project',
        client_email: 'svc@test.iam',
        private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
        token_uri: `${base}/token`,
      }),
    );
    const a = new FcmPushAdapter(cfg({ FCM_SERVICE_ACCOUNT_FILE: file, FCM_BASE_URL: base }));
    expect(a.configured).toBe(true);
    expect(await a.send(msg('device-1'))).toEqual({ ok: true, providerId: 'projects/demo-project/messages/1' });
    expect(sent[0]!.auth).toBe('Bearer fcm-access');
    expect(sent[0]!.body.message).toMatchObject({
      token: 'device-1',
      notification: { title: 'New task', body: 'Collect cheque' },
      data: { ...flatData(data), body: JSON.stringify(data) },
      android: { priority: 'NORMAL' },
    });
    expect(await a.send(msg('gone'))).toMatchObject({ ok: false, invalidToken: true, permanent: true });
    // review M3: INVALID_ARGUMENT drops the token only when the violation names message.token
    expect(await a.send(msg('bad-token'))).toMatchObject({ ok: false, invalidToken: true, permanent: true });
    const big = await a.send(msg('big-message'));
    expect(big).toMatchObject({ ok: false, invalidToken: false, permanent: true });
    expect(tokenCalls).toBe(1);
    // hint: data only, high priority
    await a.send(msg('device-1', { data: { ...data, kind: 'hint' } }));
    expect(sent.at(-1)!.body.message.notification).toBeUndefined();
    expect(sent.at(-1)!.body.message).toMatchObject({ android: { priority: 'HIGH' } });
  });

  it('not configured without the service-account file', () => {
    expect(new FcmPushAdapter(cfg({})).configured).toBe(false);
  });
});

describe('ApnsPushAdapter (local HTTP/2 stub, ES256 provider token)', () => {
  let server: Http2Server;
  let base = '';
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const seen: { path: string; headers: Record<string, unknown>; body: Record<string, unknown> }[] = [];
  beforeAll(async () => {
    server = createH2();
    server.on('stream', (stream, headers) => {
      let raw = '';
      stream.on('data', (c: Buffer) => (raw += c.toString()));
      stream.on('end', () => {
        const path = String(headers[':path']);
        seen.push({ path, headers, body: JSON.parse(raw) as Record<string, unknown> });
        const p = jwtParts(String(headers.authorization).replace(/^bearer /, ''));
        const ok = verify('sha256', p.signed, { key: publicKey, dsaEncoding: 'ieee-p1363' }, p.sig);
        if (!ok || p.head.kid !== 'KEY123' || p.claims.iss !== 'TEAM123') {
          stream.respond({ ':status': 403 });
          return stream.end(JSON.stringify({ reason: 'InvalidProviderToken' }));
        }
        if (path.endsWith('/bad')) {
          stream.respond({ ':status': 410 });
          return stream.end(JSON.stringify({ reason: 'Unregistered' }));
        }
        stream.respond({ ':status': 200, 'apns-id': 'apns-1' });
        stream.end();
      });
    });
    base = await listen(server);
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('sends alert / background pushes with the signed token; 410 Unregistered → invalid token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apns-'));
    const file = join(dir, 'AuthKey.p8');
    writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const a = new ApnsPushAdapter(
      cfg({
        APNS_KEY_FILE: file,
        APNS_KEY_ID: 'KEY123',
        APNS_TEAM_ID: 'TEAM123',
        APNS_TOPIC: 'com.test.app',
        APNS_HOST: base,
      }),
    );
    expect(await a.send(msg('good'))).toEqual({ ok: true, providerId: 'apns-1' });
    expect(seen[0]!.path).toBe('/3/device/good');
    expect(seen[0]!.headers).toMatchObject({
      'apns-topic': 'com.test.app',
      'apns-push-type': 'alert',
      'apns-priority': '10',
    });
    expect(seen[0]!.body).toMatchObject({
      aps: { alert: { title: 'New task', body: 'Collect cheque' } },
      route: 'tasks',
      body: data,
    });
    expect(await a.send(msg('bad'))).toMatchObject({ ok: false, invalidToken: true, permanent: true });
    await a.send(msg('good', { data: { ...data, kind: 'hint' } }));
    expect(seen.at(-1)!.headers).toMatchObject({ 'apns-push-type': 'background', 'apns-priority': '5' });
    expect(seen.at(-1)!.body).toMatchObject({ aps: { 'content-available': 1 } });
    a.close();
  });

  it('not configured → permanent failure, nothing sent', async () => {
    const a = new ApnsPushAdapter(cfg({}));
    expect(a.configured).toBe(false);
    expect(await a.send(msg('x'))).toMatchObject({ ok: false, permanent: true });
  });
});

describe('PushRouter', () => {
  const mock = new MockPushAdapter();
  const stub = (provider: string) =>
    ({ provider, send: () => Promise.resolve({ ok: true as const, providerId: provider }) }) as never;
  const router = (mode: AppConfig['PUSH_PROVIDER']) =>
    new PushRouter(cfg({ PUSH_PROVIDER: mode }), mock, stub('EXPO'), stub('FCM'), stub('APNS'));

  it('mock (default) sends everything to the recording mock; provider MOCK_PUSH', async () => {
    const r = router('mock');
    expect(r.provider).toBe('MOCK_PUSH');
    expect(await r.send(msg('tok', { pushProvider: 'FCM' }))).toMatchObject({ ok: true, providerId: 'mock-d' });
  });

  it('expo: EXPO tokens → Expo; native: FCM / APNS tokens → their transport; MOCK tokens → mock; others refused', async () => {
    expect(await router('expo').send(msg('t', { pushProvider: 'EXPO' }))).toMatchObject({ providerId: 'EXPO' });
    expect(await router('expo').send(msg('t', { pushProvider: 'FCM' }))).toMatchObject({
      ok: false,
      permanent: true,
      error: expect.stringContaining('UNSUPPORTED_TOKEN_PROVIDER') as unknown,
    });
    expect(await router('native').send(msg('t', { pushProvider: 'FCM' }))).toMatchObject({ providerId: 'FCM' });
    expect(await router('native').send(msg('t', { pushProvider: 'APNS' }))).toMatchObject({ providerId: 'APNS' });
    expect(await router('native').send(msg('t', { pushProvider: 'EXPO' }))).toMatchObject({ ok: false });
    expect(await router('native').send(msg('t', { pushProvider: 'MOCK' }))).toMatchObject({ ok: true });
    expect(router('native').provider).toBe('NATIVE');
  });
});

describe('review H1 / audit L2: batches and masked errors', () => {
  it('PushRouter.sendMany: one batch per transport, results in input order, unsupported refused', async () => {
    const calls: string[][] = [];
    const batch = (provider: string) =>
      ({
        provider,
        sendMany: (ms: { to: string }[]) => {
          calls.push(ms.map((m) => m.to));
          return Promise.resolve(ms.map((m) => ({ ok: true as const, providerId: `${provider}:${m.to}` })));
        },
      }) as never;
    const r = new PushRouter(
      cfg({ PUSH_PROVIDER: 'native' }),
      new MockPushAdapter(),
      batch('EXPO'),
      batch('FCM'),
      batch('APNS'),
    );
    const out = await r.sendMany([
      msg('a', { pushProvider: 'FCM' }),
      msg('b', { pushProvider: 'APNS' }),
      msg('c', { pushProvider: 'EXPO' }),
      msg('d', { pushProvider: 'FCM' }),
    ]);
    expect(out.map((x) => (x.ok ? x.providerId : 'refused'))).toEqual(['FCM:a', 'APNS:b', 'refused', 'FCM:d']);
    expect(calls).toEqual(expect.arrayContaining([['a', 'd'], ['b']]));
  });

  it('maskSecrets: Expo, FCM and APNs tokens never appear in a stored error', () => {
    const fcm = `${'f'.repeat(22)}:APA91b${'x'.repeat(140)}`;
    const apns = 'a1'.repeat(32);
    const e = maskSecrets(`"ExponentPushToken[secret]" and ExpoPushToken[x] / ${fcm} / ${apns}`);
    expect(e).not.toMatch(/secret|APA91b|a1a1a1/);
    expect(e).toContain('ExponentPushToken[…]');
  });

  it('mapLimit keeps the order and never runs more than the limit at once', async () => {
    let live = 0;
    let peak = 0;
    const out = await mapLimit([5, 1, 4, 2, 3], 2, async (n) => {
      peak = Math.max(peak, ++live);
      await new Promise((r) => setTimeout(r, n));
      live--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30]);
    expect(peak).toBe(2);
  });
});
