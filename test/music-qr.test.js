'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { qrImage } = require('../server/music-qr');

test('login URL is rendered locally as a PNG QR code', async () => {
  const image = await qrImage('', 'https://music.163.com/login?codekey=test');
  const png = Buffer.from(image.split(',')[1], 'base64');
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.match(image, /^data:image\/png;base64,/);
  await assert.rejects(qrImage('', 'http://invalid.example/'));
});

test('upstream PNG data is retained without external image requests', async () => {
  const image = 'data:image/png;base64,iVBORw0KGgo=';
  assert.equal(await qrImage(image, ''), image);
});

test('WeChat uses the platform QR image instead of encoding its login page', async () => {
  const image = 'https://open.weixin.qq.com/connect/qrcode/abc-123';
  assert.equal(await qrImage(image, 'https://open.weixin.qq.com/connect/qrconnect'), image);
});
