const assert = require('assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const {
  buildFallbackLogoSvg,
  getLogoResponse,
  getRemoteLogoUrl,
  isSafeExternalLogoUrl,
} = require('../utils/logoCache');

async function run() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'logo-cache-test-'));

  try {
    assert.strictEqual(
      getRemoteLogoUrl('AAPL'),
      'https://icons.duckduckgo.com/ip3/apple.com.ico'
    );
    assert.strictEqual(
      getRemoteLogoUrl('BTC'),
      'https://assets.coincap.io/assets/icons/btc@2x.png'
    );
    assert.strictEqual(
      getRemoteLogoUrl('SPCX'),
      'https://icons.duckduckgo.com/ip3/spacex.com.ico'
    );
    // 币种管理里填官网域名：未上市公司没有代码，按域名取网站图标
    assert.strictEqual(
      getRemoteLogoUrl('ANTHROPIC', ' Anthropic.com '),
      'https://icons.duckduckgo.com/ip3/anthropic.com.ico'
    );
    assert.strictEqual(
      getRemoteLogoUrl('OPENAI', 'www.openai.com'),
      'https://icons.duckduckgo.com/ip3/www.openai.com.ico'
    );
    // 不是域名的文本不当域名用
    assert.strictEqual(
      getRemoteLogoUrl('BTC', 'not a domain'),
      'https://assets.coincap.io/assets/icons/btc@2x.png'
    );
    // SSRF 防护：内网/回环/云元数据地址必须被拦截，回退到安全的默认图标源
    assert.strictEqual(isSafeExternalLogoUrl('http://127.0.0.1:3001/secret'), false);
    assert.strictEqual(isSafeExternalLogoUrl('http://localhost/admin'), false);
    assert.strictEqual(isSafeExternalLogoUrl('http://169.254.169.254/latest/meta-data/'), false);
    assert.strictEqual(isSafeExternalLogoUrl('http://192.168.1.1/logo.png'), false);
    assert.strictEqual(isSafeExternalLogoUrl('http://[::1]/logo.png'), false);
    assert.strictEqual(isSafeExternalLogoUrl('https://cdn.example.com/logo.png'), true);
    assert.strictEqual(
      getRemoteLogoUrl('BTC', 'http://127.0.0.1:8080/internal.png'),
      'https://assets.coincap.io/assets/icons/btc@2x.png'
    );
    // XML 转义：特殊字符不得破坏 SVG 结构
    const escapedSvg = buildFallbackLogoSvg('A<&>');
    assert.ok(escapedSvg.includes('A&lt;&amp;&gt;'));

    const aaoiLogo = await getLogoResponse('AAOI', { cacheDir: tempDir });
    assert.strictEqual(aaoiLogo.contentType, 'image/svg+xml; charset=utf-8');
    assert.strictEqual(aaoiLogo.source, 'inline');
    assert.match(aaoiLogo.body.toString('utf8'), /aaoi-official-bg/);

    const estateLogo = await getLogoResponse('ESTATE', { cacheDir: tempDir });
    assert.strictEqual(estateLogo.contentType, 'image/svg+xml; charset=utf-8');
    assert.strictEqual(estateLogo.source, 'inline');
    assert.match(estateLogo.body.toString('utf8'), /house-bg/);

    const hogLogo = await getLogoResponse('CN_HOG', { cacheDir: tempDir });
    assert.strictEqual(hogLogo.contentType, 'image/svg+xml; charset=utf-8');
    assert.strictEqual(hogLogo.source, 'inline');
    assert.match(hogLogo.body.toString('utf8'), /hog-bg/);

    const samsungLogo = await getLogoResponse('SAMSUNG', { cacheDir: tempDir });
    assert.strictEqual(samsungLogo.contentType, 'image/svg+xml; charset=utf-8');
    assert.strictEqual(samsungLogo.source, 'inline');
    assert.match(samsungLogo.body.toString('utf8'), /samsung-bg/);

    const skHynixLogo = await getLogoResponse('SK_HYNIX', { cacheDir: tempDir });
    assert.strictEqual(skHynixLogo.contentType, 'image/svg+xml; charset=utf-8');
    assert.strictEqual(skHynixLogo.source, 'inline');
    assert.match(skHynixLogo.body.toString('utf8'), /sk-hynix-bg/);

    const vegaLogo = await getLogoResponse('VEGA', { cacheDir: tempDir });
    assert.strictEqual(vegaLogo.contentType, 'image/svg+xml; charset=utf-8');
    assert.strictEqual(vegaLogo.source, 'inline');
    assert.match(vegaLogo.body.toString('utf8'), /volatility-bg/);

    let downloadCount = 0;
    const httpClient = {
      async get(url) {
        downloadCount += 1;
        assert.strictEqual(url, 'https://assets.coincap.io/assets/icons/btc@2x.png');
        return {
          data: Buffer.from('fake-png'),
          headers: { 'content-type': 'image/png' },
        };
      },
    };

    const first = await getLogoResponse('BTC', { cacheDir: tempDir, httpClient });
    assert.strictEqual(first.contentType, 'image/png');
    assert.strictEqual(first.cacheHit, false);
    assert.strictEqual(downloadCount, 1);

    const second = await getLogoResponse('BTC', { cacheDir: tempDir, httpClient });
    assert.strictEqual(second.contentType, 'image/png');
    assert.strictEqual(second.cacheHit, true);
    assert.strictEqual(second.body.toString('utf8'), 'fake-png');
    assert.strictEqual(downloadCount, 1);

    const failingHttpClient = {
      async get() {
        throw new Error('remote unavailable');
      },
    };
    const fallback = await getLogoResponse('FARTCOIN', {
      cacheDir: tempDir,
      httpClient: failingHttpClient,
    });
    assert.strictEqual(fallback.contentType, 'image/svg+xml; charset=utf-8');
    assert.strictEqual(fallback.source, 'fallback');
    assert.match(fallback.body.toString('utf8'), /FART/);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }

  console.log('logoCache.test.js passed');
}

run().catch(error => {
  console.error(error);
  process.exit(1);
});
