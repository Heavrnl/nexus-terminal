import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import ts from 'typescript';

const require = createRequire(import.meta.url);

// 控制器依赖整个 websocket 模块，这里只替换项目内部依赖，express / archiver 都用真实实现
function loadController(clientStates: Map<string, unknown>) {
  const source = readFileSync(new URL('../src/sftp/sftp.controller.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const load = (id: string) => (id === '../websocket' ? { clientStates } : id.startsWith('.') ? {} : require(id));
  const module = { exports: {} as Record<string, express.RequestHandler> };
  new Function('require', 'module', 'exports', outputText)(load, module, module.exports);
  return module.exports;
}

test('file and folder downloads keep names in any language', async (t) => {
  const sftp = {
    lstat: (path: string, cb: Function) =>
      cb(undefined, { isDirectory: () => !path.endsWith('.txt'), isFile: () => path.endsWith('.txt'), size: 4 }),
    readdir: (_path: string, cb: Function) => cb(undefined, []),
    createReadStream: () => Readable.from([Buffer.from('text')]),
  };
  const { downloadFile, downloadDirectory } = loadController(
    new Map([['s1', { ws: { userId: 1 }, dbConnectionId: 1, sftp }]]),
  );

  const app = express();
  app.use((req, _res, next) => {
    (req as any).session = { userId: 1 };
    next();
  });
  app.get('/download', downloadFile);
  app.get('/download-directory', downloadDirectory);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;

  const download = async (route: string, name: string) => {
    const remotePath = encodeURIComponent(`/home/user/${name}`);
    const response = await fetch(`http://127.0.0.1:${port}/${route}?connectionId=1&remotePath=${remotePath}`);
    assert.equal(response.status, 200, name);
    const disposition = response.headers.get('content-disposition') ?? '';
    const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/)?.[1];
    return {
      fileName: encoded ? decodeURIComponent(encoded) : disposition.match(/filename="?([^";]+)/)?.[1],
      type: response.headers.get('content-type'),
      body: Buffer.from(await response.arrayBuffer()),
    };
  };

  for (const name of ['reports', 'Música', '文档', 'Документы', 'ドキュメント', '100% done']) {
    const folder = await download('download-directory', name);
    assert.equal(folder.fileName, `${name}.zip`);
    assert.equal(folder.type, 'application/zip');
    assert.equal(folder.body.subarray(0, 2).toString(), 'PK');

    const file = await download('download', `${name}.txt`);
    assert.equal(file.fileName, `${name}.txt`);
    assert.equal(file.type, 'application/octet-stream');
    assert.equal(file.body.toString(), 'text');
  }
});
