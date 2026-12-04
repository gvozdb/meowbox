'use strict';
require('reflect-metadata');
const assert = require('node:assert/strict');
const test = require('node:test');
const { BadRequestException } = require('@nestjs/common');
const { plainToInstance } = require('class-transformer');
const { validate } = require('class-validator');
const { CreateStorageLocationDto } = require('../src/storage-locations/storage-locations.dto');
const { GlobalExceptionFilter } = require('../src/common/filters/http-exception.filter');

async function nameErrors(name) {
  const dto = plainToInstance(CreateStorageLocationDto, { name, type: 'S3', config: {} });
  return (await validate(dto)).flatMap((error) => Object.values(error.constraints || {}));
}

test('storage names accept the punctuation people actually type', async () => {
  for (const name of ['S3 reg.ru (goldholod-backups)', 'Яндекс.Диск (Backups/203.0.113.10)', 'Мой S3 / Yandex backup']) {
    assert.deepEqual(await nameErrors(name), [], name);
  }
  for (const name of ['a;b', 'name`whoami`', 'x$y', 'line\nbreak']) {
    assert.match((await nameErrors(name)).join(' '), /Имя хранилища/, name);
  }
});

test('validation failures reach the client with their reason', () => {
  let payload;
  const response = { status: () => ({ json: (body) => { payload = body; } }) };
  const host = { switchToHttp: () => ({ getResponse: () => response }) };
  new GlobalExceptionFilter().catch(new BadRequestException({
    statusCode: 400, error: 'Bad Request', message: ['Имя хранилища: буквы, цифры'],
  }), host);
  assert.equal(payload.error.code, 'VALIDATION_ERROR');
  assert.match(payload.error.message, /Имя хранилища: буквы, цифры/);
  assert.deepEqual(payload.error.details.validation, ['Имя хранилища: буквы, цифры']);
});
