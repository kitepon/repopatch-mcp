import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { StoreCipher } from './store-cipher.js';

describe('StoreCipher', () => {
  it('encrypts and decrypts roundtrip', async () => {
    const cipher = StoreCipher.fixed(randomBytes(32));
    const plain = Buffer.from('{"secret":"ok"}', 'utf8');
    const enc = await cipher.encrypt(plain);
    assert.equal(enc.subarray(0, 4).toString('utf8'), 'RPT1');
    const dec = await cipher.decrypt(enc);
    assert.deepEqual(dec, plain);
  });

  it('rejects tampered ciphertext or wrong magic', async () => {
    const cipher = StoreCipher.fixed(randomBytes(32));
    const enc = await cipher.encrypt(Buffer.from('hello', 'utf8'));
    enc[enc.length - 1] ^= 0xff;
    await assert.rejects(() => cipher.decrypt(enc));
    await assert.rejects(() => cipher.decrypt(Buffer.from('BAD1' + 'x'.repeat(40))), /unrecognized/);
  });
});
