import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { mock, test } from 'node:test';

const save = mock.fn(async () => {});
const bucket = mock.fn(() => ({ file: () => ({ save }) }));
export const quotePrefix = 'quotes/';
export const reserveQuote = mock.fn(async () => {});

export class Storage {
  bucket = bucket;
}

test('quote storage requires a permitted type and a matching signature', async (t) => {
  const storageUrl = new URL('../server/storage.ts', import.meta.url);
  const errorsUrl = new URL('../server/errors.ts', import.meta.url);
  const errors = stripTypeScriptTypes(readFileSync(errorsUrl, 'utf8'), { mode: 'transform' });
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === storageUrl.href) {
        if (specifier === '@google-cloud/storage') return nextResolve(import.meta.url, context);
        if (specifier === './quote-quota') return nextResolve(import.meta.url, context);
        if (specifier === './errors') return nextResolve(`data:text/javascript,${encodeURIComponent(errors)}`, context);
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { saveQuote } = await import(storageUrl.href);

  for (const key of ['NEANDER_STORAGE_BUCKET', 'GOOGLE_CLOUD_PROJECT']) {
    const previous = process.env[key];
    process.env[key] = 'test';
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  for (const [type, bytes] of [
    ['text/plain', '%PDF-'],
    ['constructor', '%PDF-'],
    ['application/pdf', 'plain text'],
  ]) {
    await assert.rejects(saveQuote('workspace', new File([bytes], 'quote', { type })), {
      status: 422,
      message: 'Choose a valid PDF, PNG, or JPEG quote.',
    });
    assert.equal(bucket.mock.callCount(), 0);
    assert.equal(save.mock.callCount(), 0);
    assert.equal(reserveQuote.mock.callCount(), 0);
  }

  for (const [type, bytes] of [
    ['application/pdf', '%PDF-'],
    ['image/jpeg', Uint8Array.of(255, 216, 255)],
    ['image/png', Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)],
  ]) {
    const quote = await saveQuote('workspace', new File([bytes], 'quote', { type }));
    assert.equal(quote.type, type);
    assert.deepEqual(reserveQuote.mock.calls.at(-1).arguments.slice(1), ['workspace', quote.key, bytes.length]);
    assert.equal(save.mock.calls.at(-1).arguments[1].contentType, type);
  }
  assert.equal(save.mock.callCount(), 3);

  reserveQuote.mock.mockImplementationOnce(async () => { throw new Error('fixture database unavailable'); });
  await assert.rejects(saveQuote('workspace', new File(['%PDF-'], 'quote', {type:'application/pdf'})), {status:503});
  assert.equal(save.mock.callCount(), 3);
});
