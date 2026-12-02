import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GET } from '../app/api/health/route.ts';
test('public health contract returns JSON without application credentials', async () => {
  const response=GET();
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type'),/application\/json/);
  assert.deepEqual(await response.json(),{status:'ok'});
});
