/**
 * 局内状态解析测试
 *
 * 报文形状取自**真机实采**（`debug/live-probe.json`，2026-10-05）：
 * 字段名/类型按真机抄，避免"照文档写解析器"这类错误。
 */

import assert from 'node:assert/strict';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import { test } from 'node:test';

import {
  createLiveDataClient,
  httpsGetJson,
  parseLiveChampionNames,
  parseLivePlayerState,
} from './live-data.ts';

/** 真机报文的裁剪版（保留触发状态机要用的字段）。 */
function payload(over: Record<string, unknown> = {}): unknown {
  const activePlayer = {
    level: 7,
    riotId: '小泥人蹲着#86079',
    summonerName: '小泥人蹲着#86079',
    championName: '光辉女郎',
    ...(over['activePlayer'] as Record<string, unknown> | undefined),
  };
  const me = {
    riotId: '小泥人蹲着#86079',
    championName: '光辉女郎',
    level: 7,
    isDead: false,
    respawnTimer: 0,
    ...(over['me'] as Record<string, unknown> | undefined),
  };
  return {
    activePlayer,
    allPlayers: over['allPlayers'] ?? [me],
    events: { Events: [] },
    gameData: { gameMode: 'KIWI', gameTime: 613.4, mapNumber: 12, ...(over['gameData'] as Record<string, unknown> | undefined) },
  };
}

/* ------------------------------------------------------------------ */
/* 解析                                                                */
/* ------------------------------------------------------------------ */

test('parseLivePlayerState：真机报文 → 四个关键字段都解析出来', () => {
  const s = parseLivePlayerState(payload({ me: { level: 11, isDead: true, respawnTimer: 8.5 } }));
  assert.ok(s !== null);
  assert.equal(s.gameMode, 'KIWI');
  assert.equal(s.gameTime, 613.4);
  assert.equal(s.level, 11);
  assert.equal(s.isDead, true);
  assert.equal(s.respawnTimer, 8.5);
  assert.equal(s.riotId, '小泥人蹲着#86079');
});

test('parseLivePlayerState：等级取**玩家列表**里我的那条（与 activePlayer 可能不同步）', () => {
  const s = parseLivePlayerState(payload({ me: { level: 9 } }));
  assert.equal(s?.level, 9);
});

test('parseLivePlayerState：riotId 不一致时回落到 summonerName', () => {
  const s = parseLivePlayerState(
    payload({ activePlayer: { riotId: '' }, me: { riotId: undefined, summonerName: '小泥人蹲着#86079' } }),
  );
  assert.ok(s !== null, '应能通过 summonerName 找到自己');
  assert.equal(s?.isDead, false);
});

test('parseLivePlayerState：找不到我自己 → null（不瞎猜，宁可不开截屏）', () => {
  const s = parseLivePlayerState(payload({ allPlayers: [{ riotId: '别人#0001', isDead: true, level: 3 }] }));
  assert.equal(s, null);
});

test('parseLivePlayerState：缺 isDead / gameTime → null', () => {
  assert.equal(parseLivePlayerState(payload({ me: { isDead: undefined } })), null);
  assert.equal(parseLivePlayerState(payload({ gameData: { gameTime: undefined } })), null);
});

test('parseLivePlayerState：非局内报文（登录队列/错误页）→ null', () => {
  assert.equal(parseLivePlayerState(null), null);
  assert.equal(parseLivePlayerState({}), null);
  assert.equal(parseLivePlayerState('not json'), null);
  assert.equal(parseLivePlayerState([1, 2, 3]), null);
});

test('parseLivePlayerState：respawnTimer 缺失时按 0（不该因此整条作废）', () => {
  const s = parseLivePlayerState(payload({ me: { respawnTimer: undefined } }));
  assert.equal(s?.respawnTimer, 0);
});

/* ------------------------------------------------------------------ */
/* "我是谁"的名字（真机形状：rawChampionName / championName）            */
/* ------------------------------------------------------------------ */

test('parseLiveChampionNames：真机 rawChampionName → 可解析出英文别名', () => {
  const names = parseLiveChampionNames(
    payload({
      activePlayer: {
        rawChampionName: 'game_character_displayname_Gragas',
        championName: '酒桶',
      },
    }),
  );
  assert.equal(names?.rawChampionName, 'game_character_displayname_Gragas');
  assert.equal(names?.championName, '酒桶');
});

test('parseLiveChampionNames：老报文没有 rawChampionName 时给中文名/玩家列表名（不当成错误）', () => {
  const names = parseLiveChampionNames(
    payload({ activePlayer: { rawChampionName: undefined } }),
  );
  assert.equal(names?.rawChampionName, '');
  assert.equal(names?.championName, '光辉女郎');
  assert.equal(names?.myChampionName, '光辉女郎');
});

test('parseLiveChampionNames：allPlayers 里"我"那条按 riotId 定位（不是第一条）', () => {
  const names = parseLiveChampionNames(
    payload({
      activePlayer: { rawChampionName: '', championName: '' },
      allPlayers: [
        { riotId: '别人#0001', championName: '生化魔人' },
        { riotId: '小泥人蹲着#86079', championName: '酒桶' },
      ],
    }),
  );
  assert.equal(names?.myChampionName, '酒桶');
});

test('parseLiveChampionNames：没有 activePlayer（非局内报文）→ null', () => {
  assert.equal(parseLiveChampionNames(null), null);
  assert.equal(parseLiveChampionNames({}), null);
  assert.equal(parseLiveChampionNames({ gameData: { gameTime: 1 } }), null);
});

test('客户端：getChampionNames 同样走 allgamedata，失败返回 null 并记原因', async () => {
  let seen = '';
  const ok = createLiveDataClient({
    fetchJson: (url) => {
      seen = url;
      return Promise.resolve(
        payload({ activePlayer: { rawChampionName: 'game_character_displayname_Lux' } }),
      );
    },
  });
  assert.equal(
    (await ok.getChampionNames())?.rawChampionName,
    'game_character_displayname_Lux',
  );
  assert.equal(seen, 'https://127.0.0.1:2999/liveclientdata/allgamedata');

  const bad = createLiveDataClient({ fetchJson: () => Promise.reject(new Error('ECONNREFUSED')) });
  assert.equal(await bad.getChampionNames(), null);
  assert.match(bad.lastError ?? '', /ECONNREFUSED/);
});

/* ------------------------------------------------------------------ */
/* 客户端（注入请求实现）                                                */
/* ------------------------------------------------------------------ */

test('客户端：不在局内（连接失败）→ null 且记录原因，不抛异常', async () => {
  const client = createLiveDataClient({
    fetchJson: () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:2999')),
  });
  assert.equal(await client.getPlayerState(), null);
  assert.match(client.lastError ?? '', /ECONNREFUSED/);
});

test('客户端：成功 → 返回状态并清空 lastError', async () => {
  const client = createLiveDataClient({
    fetchJson: () => Promise.resolve(payload({ me: { isDead: true, respawnTimer: 3 } })),
  });
  const s = await client.getPlayerState();
  assert.equal(s?.isDead, true);
  assert.equal(client.lastError, null);
});

test('客户端：请求的 URL 指向 allgamedata（一次拿全量）', async () => {
  let seen = '';
  const client = createLiveDataClient({
    baseUrl: 'https://127.0.0.1:2999',
    fetchJson: (url) => {
      seen = url;
      return Promise.resolve(payload());
    },
  });
  await client.getPlayerState();
  assert.equal(seen, 'https://127.0.0.1:2999/liveclientdata/allgamedata');
});

/* ------------------------------------------------------------------ */
/* 默认 httpsGetJson（本地 TLS 服务；自签证书仅用于测试）                */
/* ------------------------------------------------------------------ */

/**
 * 测试专用自签证书（ECDSA P-256，CN/SAN=127.0.0.1，口令 `hexbox-test-only`）。
 * 只在本文件的本地回环 TLS 服务里使用，不是任何真实环境凭据。
 */
const TEST_PFX = Buffer.from(
  [
    'MIIDtwIBAzCCA3MGCSqGSIb3DQEHAaCCA2QEggNgMIIDXDCCAW0GCSqGSIb3DQEHAaCCAV4EggFaMIIBVjCCAVIGCyqGSIb3DQEM',
    'CgECoIHMMIHJMBwGCiqGSIb3DQEMAQMwDgQIfRItN2lSPv8CAgfQBIGoq1xuMZjfRV7BXchSoZo2n5GKIbdn5I+vQ9ewwssXR+xr',
    'zbTjcvwdDUsamFaQPhK21WKC6v9GP/sIWtEmSKUvPmJoQ6bLfb6h2WOUsU+fjHroNVLTJuNyqC/4XvhbLjwHST/6SZd9LPqZ5vEw',
    'vFj6ndrVVQPiGGn15Ti4bgBNvnHQK0ZtrZ/j4Wko7AtiQSGQaDo0xlOgbl7B5vvrFJc8gBqEIgAg9zkSMXQwEwYJKoZIhvcNAQkV',
    'MQYEBAEAAAAwXQYJKwYBBAGCNxEBMVAeTgBNAGkAYwByAG8AcwBvAGYAdAAgAFMAbwBmAHQAdwBhAHIAZQAgAEsAZQB5ACAAUwB0',
    'AG8AcgBhAGcAZQAgAFAAcgBvAHYAaQBkAGUAcjCCAecGCSqGSIb3DQEHBqCCAdgwggHUAgEAMIIBzQYJKoZIhvcNAQcBMBwGCiqG',
    'SIb3DQEMAQMwDgQIifqKQqYXossCAgfQgIIBoACOMDWcwtHqeZP68nUofvXddX+mn8ZtMo9A7NHi8nwVD6ZUacDIgSixaJkaCYZR',
    'vXQInfPkKZo9WepN9lARLYwD4PgSckMdaj2BRzeP0DVRtBBY4hmD0ztCj5juQyzKe9eBzkdFL6pZahVw34293yEvlSPU5NXZf1Rg',
    '8TqTGbyOBCJjxAPdhTx3Y7XMJnBi+EL9tkfhkiifxX9C8C6wIKZOd7YL0R65poeACVNZ7xk7ciK6wx//hht6S23Wjls28jrkV+yp',
    'io/Lzy9PDtkRgANnYPumkHy+N8dKiOTa3BfBw1sMZfpFd/6faY1b66Ve5YqKQNuPHjDOVyTgs/oZfg1xADR+NVSQvaZhVEfCc1uk',
    'WiFLiFkXfDbe+FXWnaI+osPt5IOB2tLuoPfReY0u4PfhnqhTOjTE7rzN3E9Ct3a1W8ahjytQYvUauOQkOkWikhy3/7o1aQmJCrxd',
    'wxNveOX+HdsftJnGvvtAC4T4HtHnYxuss9MUScuOOCbfgdy3FxnvqHenstzumdaD3Kt87nMt8usf5LnFF+JAijczPsJDMDswHzAH',
    'BgUrDgMCGgQUxIWZhbakMSUNkrH1xvdBs8WqJVMEFL39bMWjOnmuAj2Btdt6ZFJln/BMAgIH0A==',
  ].join(''),
  'base64',
);
const TEST_PFX_PASSPHRASE = 'hexbox-test-only';

interface TestServer {
  readonly baseUrl: string;
  readonly sockets: Set<Socket>;
  close(): Promise<void>;
}

async function startHttpsServer(
  onRequest: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<TestServer> {
  const sockets = new Set<Socket>();
  const server: Server = createHttpsServer(
    { pfx: TEST_PFX, passphrase: TEST_PFX_PASSPHRASE },
    (req, res) => onRequest(req, res),
  );
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `https://127.0.0.1:${port}`,
    sockets,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function rejectionWithin(promise: Promise<unknown>, ms: number): Promise<Error> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    promise.then(
      () => ({ kind: 'resolved' as const }),
      (error: unknown) => ({ kind: 'rejected' as const, error }),
    ),
    new Promise<{ kind: 'timeout' }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), ms);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (outcome.kind === 'timeout') throw new Error(`超过 ${ms}ms 仍未 settle`);
  assert.equal(outcome.kind, 'rejected', '预期 reject，但 promise resolve 了');
  assert.ok(outcome.error instanceof Error, 'reject 原因应为 Error');
  return outcome.error;
}

async function settlementWithin<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`超过 ${ms}ms 仍未 settle`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitForNoSockets(sockets: Set<Socket>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (sockets.size === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return sockets.size === 0;
}

test('httpsGetJson：200 JSON 正常解析（保留 TLS/JSON 行为）', async () => {
  const body = JSON.stringify(payload({ me: { level: 12 } }));
  const srv = await startHttpsServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(body);
  });
  try {
    const parsed = await httpsGetJson(`${srv.baseUrl}/liveclientdata/allgamedata`, 1000);
    assert.equal(parseLivePlayerState(parsed)?.level, 12);
  } finally {
    await srv.close();
  }
});

test('httpsGetJson：200 响应头/部分 body 后 socket 被销毁 → 限时 reject', async () => {
  const srv = await startHttpsServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '200' });
    res.write('{"activePlayer":{"level":3', () => {
      // 让响应头与部分 body 先到达客户端，再模拟客户端退出/重启导致的中断。
      setTimeout(() => res.socket?.destroy(), 20);
    });
  });
  try {
    const started = Date.now();
    const err = await rejectionWithin(
      httpsGetJson(`${srv.baseUrl}/liveclientdata/allgamedata`, 5000),
      1500,
    );
    assert.match(err.message, /响应中断|aborted|ECONNRESET|socket hang up/i);
    assert.ok(Date.now() - started < 1500);
  } finally {
    await srv.close();
  }
});

test('httpsGetJson：200 响应头后停滞 → 按 timeoutMs reject 并断开 socket', async () => {
  const srv = await startHttpsServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '200' });
    res.write('{"activePlayer":');
  });
  try {
    const err = await rejectionWithin(
      httpsGetJson(`${srv.baseUrl}/liveclientdata/allgamedata`, 150),
      1500,
    );
    assert.match(err.message, /超时/);
    assert.ok(
      await waitForNoSockets(srv.sockets, 1000),
      '超时后客户端应销毁连接（服务端 socket 关闭）',
    );
  } finally {
    await srv.close();
  }
});

test('httpsGetJson：非 200 仍按 HTTP 状态码 reject', async () => {
  const srv = await startHttpsServer((_req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end('{"error":"unavailable"}');
  });
  try {
    const err = await rejectionWithin(
      httpsGetJson(`${srv.baseUrl}/liveclientdata/allgamedata`, 1000),
      1500,
    );
    assert.equal(err.message, 'HTTP 503');
  } finally {
    await srv.close();
  }
});

test('客户端：截断响应时 getPlayerState / getChampionNames 均限时返回 null 并记录原因', async () => {
  const srv = await startHttpsServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '200' });
    res.write('{"activePlayer":{"level":3', () => {
      setTimeout(() => res.socket?.destroy(), 20);
    });
  });
  try {
    for (const method of ['getPlayerState', 'getChampionNames'] as const) {
      const client = createLiveDataClient({ baseUrl: srv.baseUrl, timeoutMs: 5000 });
      const started = Date.now();
      const result = await settlementWithin<unknown>(client[method](), 1500);
      assert.equal(result, null, `${method} 应把请求失败归一化为 null`);
      assert.match(client.lastError ?? '', /响应中断|aborted|ECONNRESET|socket hang up/i);
      assert.ok(Date.now() - started < 1500, `${method} 不应挂到超时`);
    }
  } finally {
    await srv.close();
  }
});
