'use strict';

require('reflect-metadata');

const assert = require('node:assert/strict');
const test = require('node:test');
const { plainToInstance } = require('class-transformer');
const { validate } = require('class-validator');

const {
  DOMAIN_REGEX,
  normalizeDomainInput,
} = require('../src/common/validators/site-names');
const {
  CreateSiteDomainDto,
  UpdateSiteDomainAliasesDto,
} = require('../src/sites/site-domains.dto');

test('domain regex accepts punycode TLDs and labels, rejects garbage', () => {
  for (const ok of ['example.com', 'xn--80aswg.xn--p1ai', 'shop.xn--p1ai', 'xn--d1acufc.xn--j1amh', 'a-b.co.uk']) {
    assert.equal(DOMAIN_REGEX.test(ok), true, ok);
  }
  for (const bad of ['сайт.рф', 'example', '-a.com', 'a..com', 'example.c0m', 'example.xn--']) {
    assert.equal(DOMAIN_REGEX.test(bad), false, bad);
  }
});

test('cyrillic domains are normalized to punycode before validation', async () => {
  assert.equal(normalizeDomainInput('Сайт.РФ'), 'xn--80aswg.xn--p1ai');
  assert.equal(normalizeDomainInput('Example.COM'), 'Example.COM');

  const dto = plainToInstance(CreateSiteDomainDto, {
    domain: 'магазин.рф',
    filesRelPath: 'www',
    aliases: ['www.магазин.рф', { domain: 'старый.рф', redirect: true }],
  });
  assert.equal(dto.domain, 'xn--80aairftm.xn--p1ai');
  assert.deepEqual(dto.aliases, [
    'www.xn--80aairftm.xn--p1ai',
    { domain: 'xn--80asucf0d.xn--p1ai', redirect: true },
  ]);
  const errors = await validate(dto);
  assert.equal(errors.some((error) => ['domain', 'aliases'].includes(error.property)), false);

  const aliases = plainToInstance(UpdateSiteDomainAliasesDto, { aliases: ['тест.рф'] });
  assert.deepEqual(await validate(aliases), []);
});
