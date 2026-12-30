import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  verifyLicenseToken,
  signLicenseToken,
  activateOnline,
  verifyOnlineWithProof,
  verifyReceiptMessage,
  COMMUNITY_LIMITS,
  PRO_LIMITS,
  licenseUpgradeHint,
  upgradePageHtml,
  upgradePageJs,
  DEFAULT_PUBLIC_KEY,
} from './license.mjs';

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');

test('unlicensed falls back to community edition limits', () => {
  const r = verifyLicenseToken('', { keys: [publicKey] });
  assert.equal(r.edition, 'community');
  assert.equal(r.state, 'unlicensed');
  assert.deepEqual(r.limits, COMMUNITY_LIMITS);
  assert.equal(r.limits.maxCostCenters, 10);
  assert.equal(r.limits.allowBatchModelAuth, false);
  assert.equal(r.limits.allowShareLinks, false);
});

test('valid LicenseHub Ed25519 pro token unlocks full limits', () => {
  const future = new Date(Date.now() + 30 * 86400 * 1000).toISOString();
  const tok = signLicenseToken({
    product: 'tokentally',
    edition: 'pro',
    plan: 'pro-month',
    customer: 'Test Corp',
    serial: 'TT-2026-0001',
    expires_at: future,
    grace_days: 7,
  }, privateKey);
  const r = verifyLicenseToken(`TOKENTALLY-LIC1.${tok}`, { keys: [publicKey] });
  assert.equal(r.edition, 'pro');
  assert.equal(r.state, 'valid');
  assert.equal(r.perpetual, false);
  assert.deepEqual(r.limits, PRO_LIMITS);
  assert.equal(r.limits.allowBatchModelAuth, true);
  assert.equal(r.limits.allowShareLinks, true);
});

test('perpetual token with expires_at=0 marks perpetual=true', () => {
  const tok = signLicenseToken({
    product: 'tokentally',
    edition: 'pro',
    plan: 'pro-year',
    expires_at: 0,
  }, privateKey);
  const r = verifyLicenseToken(`TOKENTALLY-LIC1.${tok}`, { keys: [publicKey] });
  assert.equal(r.state, 'valid');
  assert.equal(r.perpetual, true);
});

test('expired token inside grace keeps Pro, past grace downgrades to Community', () => {
  const now = new Date('2026-06-10T00:00:00Z');
  const tokGrace = signLicenseToken({
    product: 'tokentally',
    edition: 'pro',
    expires_at: '2026-06-06T00:00:00Z',
    grace_days: 7,
  }, privateKey);
  const r1 = verifyLicenseToken(tokGrace, { keys: [publicKey], now });
  assert.equal(r1.state, 'grace');
  assert.equal(r1.edition, 'pro');

  const tokExpired = signLicenseToken({
    product: 'tokentally',
    edition: 'pro',
    expires_at: '2026-06-01T00:00:00Z',
    grace_days: 7,
  }, privateKey);
  const r2 = verifyLicenseToken(tokExpired, { keys: [publicKey], now });
  assert.equal(r2.state, 'expired');
  assert.equal(r2.edition, 'community');
  assert.deepEqual(r2.limits, COMMUNITY_LIMITS);
});

test('wrong product or tampered signature is rejected cleanly', () => {
  const wrongProd = signLicenseToken({ product: 'netsa', edition: 'pro', perpetual: true }, privateKey);
  const r1 = verifyLicenseToken(wrongProd, { keys: [publicKey] });
  assert.equal(r1.state, 'invalid');
  assert.equal(r1.edition, 'community');

  const valid = signLicenseToken({ product: 'tokentally', edition: 'pro', perpetual: true }, privateKey);
  const tampered = valid.slice(0, -2) + (valid.endsWith('AA') ? 'BB' : 'AA');
  const r2 = verifyLicenseToken(tampered, { keys: [publicKey] });
  assert.equal(r2.state, 'invalid');
  assert.equal(r2.edition, 'community');

  assert.match(licenseUpgradeHint('批量模型授权'), /store\.sreyun\.com/);
  assert.equal(DEFAULT_PUBLIC_KEY, '3sKt+CDovevOgFakSGyHkjOJKG29v3jc2rc3dPIsvVY=');
});

test('upgrade page complies with strict script-src self CSP', () => {
  const html = upgradePageHtml({ status: { edition: 'community', state: 'unlicensed', limits: COMMUNITY_LIMITS }, buyUrl: 'https://store.sreyun.com/portal/products/tokentally', machineId: 'MC-TEST123456' });
  assert.ok(!/<script(?![^>]*src=)/i.test(html), 'must not embed inline script');
  assert.ok(!/\sonclick=/i.test(html), 'must not use inline onclick');
  assert.match(html, /\/upgrade\.js/);
  assert.match(html, /¥1,995/);
  assert.match(upgradePageJs(), /X-CSRF-Token/);

  const actHtml = upgradePageHtml({ status: { edition: 'pro', state: 'valid', perpetual: true, customer: 'buyer@acme.com', serial: 'TT-1', limits: PRO_LIMITS }, buyUrl: 'https://store.sreyun.com/portal/products/tokentally', machineId: 'MC-TEST123456' });
  assert.match(actHtml, /已激活 · Pro 专业版/);
  assert.match(actHtml, /id="actCode"/);
  assert.match(actHtml, /id="licFile"/);
  assert.doesNotMatch(actHtml, /¥1,995|¥399|store\.sreyun\.com|buyer@acme\.com|授权主体|id="actEmail"/);
});

test('v1.21.0 financial hardening: negative expiry, revoked key, machine binding, clock rollback, signed verify receipt', async () => {
  const now = new Date('2026-12-29T12:00:00Z');
  const nowSec = Math.floor(now.getTime() / 1000);
  const mc = 'MC-TOKENTALLY-01';
  const pubRaw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');

  // 1. Negative expires_at must be rejected
  const negTok = signLicenseToken({ product: 'tokentally', edition: 'pro', issued_at: nowSec - 60, expires_at: -5 }, privateKey);
  assert.equal(verifyLicenseToken(negTok, { keys: [publicKey], now }).state, 'invalid');

  // 2. Revoked KID rejected
  const revTok = signLicenseToken({ product: 'tokentally', kid: '2026-revoked', edition: 'pro', issued_at: nowSec - 60, expires_at: 0 }, privateKey);
  const revRes = verifyLicenseToken(revTok, { keys: [publicKey], keyEntries: [{ kid: '2026-revoked', public_key: pubRaw, status: 'revoked' }], now });
  assert.equal(revRes.state, 'invalid');

  // 3. Machine mismatch & clock rollback rejected
  const okTok = signLicenseToken({ id: 'TT-OK-1', product: 'tokentally', kid: '2026-live', edition: 'pro', install_id: mc, issued_at: nowSec - 60, expires_at: 0 }, privateKey);
  assert.equal(verifyLicenseToken(okTok, { keys: [publicKey], machineId: 'MC-OTHER', now }).state, 'invalid');
  assert.equal(verifyLicenseToken(okTok, { keys: [publicKey], machineId: mc, now, hwmUnix: nowSec + 3600 }).state, 'clock_tampered');

  // 4. Signed online verify receipt + replaced_by traversal + lhd_ device token
  let mode = 'forged';
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/v1/client/activate-code') {
        res.end(JSON.stringify({ serial: 'TT-OK-1', file: `TOKENTALLY-LIC1.${okTok}`, verify_token: 'lhd_tt_dev_1' }));
        return;
      }
      if (req.url === '/api/v1/client/verify') {
        if (mode === 'forged') {
          res.end(JSON.stringify({ status: 'valid', server_time: nowSec, nonce: body.nonce, proof: 'bad' }));
          return;
        }
        const st = body.serial === 'TT-OK-1' ? 'replaced' : 'valid';
        const rep = body.serial === 'TT-OK-1' ? 'TT-OK-2' : '';
        const msg = verifyReceiptMessage(body.serial, body.machine_code, st, rep, body.nonce, nowSec);
        const sig = crypto.sign(null, msg, privateKey).toString('base64url');
        res.end(JSON.stringify({ status: st, replaced_by: rep, server_time: nowSec, key_id: '2026-live', nonce: body.nonce, proof: sig }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;
    const act = await activateOnline({ activationCode: 'AAAAA-BBBBB-CCCCC-DDDDD', machineId: mc, baseUrl });
    assert.equal(act.verifyToken, 'lhd_tt_dev_1');
    await assert.rejects(() => verifyOnlineWithProof({ serial: 'TT-OK-1', machineId: mc, bearer: act.verifyToken, baseUrl, keys: [publicKey], now }));
    mode = 'replace';
    const ver = await verifyOnlineWithProof({ serial: 'TT-OK-1', machineId: mc, bearer: act.verifyToken, baseUrl, keys: [publicKey], now });
    assert.equal(ver.status, 'valid');
  } finally {
    srv.close();
  }
});
