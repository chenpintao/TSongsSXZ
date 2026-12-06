'use strict';

const QRCode = require('qrcode');

// QR contents stay on this server; never send login links to a third-party generator.
async function qrImage(image, url) {
  image = String(image || '');
  url = String(url || '');
  if (/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(image) && image.length < 400000) return image;
  // WeChat supplies its own QR image; its login page URL is not the QR payload.
  if (/^https:\/\/open\.weixin\.qq\.com\/connect\/qrcode\/[A-Za-z0-9_-]{1,200}$/.test(image)) return image;
  if (!/^https:\/\//.test(url) || url.length > 2048) throw new Error('平台未返回有效的登录二维码');
  return QRCode.toDataURL(url, { type: 'image/png', errorCorrectionLevel: 'M', margin: 4, width: 256 });
}

module.exports = { qrImage };
